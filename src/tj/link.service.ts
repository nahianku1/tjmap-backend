import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, type QueryExecutor } from '../database/database.service';
import { resolvePlacement } from '../database/placement';
import { ONU_PORT_LABEL } from '../onu/onu.dto';
import { assertPonAssignment } from '../olt/pon-capacity';
import { syncOnuPonVlan } from '../onu/vlan-pool';
import { CreateLinkDto, LinkCoreDto, UpdateLinkDto } from './tj.dto';

type EndpointKind = 'tj' | 'olt' | 'onu';

interface Endpoint {
  kind: EndpointKind;
  id: string;
  code: string;
  name: string | null;
  lat: number;
  lng: number;
  area_id: string | null;
}

export interface LinkPathPoint {
  lat: number;
  lng: number;
}

export interface LinkCore {
  index: number;
  label: string;
  color: string;
  status: 'connected' | 'free';
  fromCoreLabel: string | null;
  toCoreLabel: string | null;
  /** Extra loss carried by this strand, in dB (0 for a healthy core). */
  lossDb: number;
}

/** Clamps the per-core extra loss to a sane 0–99 dB range. */
function normaliseLoss(value: unknown): number {
  const loss = Number(value);
  if (!Number.isFinite(loss)) return 0;
  return Math.round(Math.min(Math.max(loss, 0), 99) * 100) / 100;
}

export interface LinkRow {
  id: string;
  from_tj_id: string | null;
  from_olt_id: string | null;
  from_onu_id: string | null;
  to_tj_id: string | null;
  to_olt_id: string | null;
  to_onu_id: string | null;
  from_code: string;
  to_code: string;
  from_name: string | null;
  to_name: string | null;
  from_lat: number;
  from_lng: number;
  to_lat: number;
  to_lng: number;
  fibre_id: string;
  cable_type: string | null;
  core_count: number;
  from_core_label: string | null;
  to_core_label: string | null;
  cores: unknown;
  tube_sizes: unknown;
  path: unknown;
  area_id: string | null;
  sub_area_id: string | null;
  sub_area_name: string | null;
  status: string;
  length_m: number | null;
  attenuation_db_per_km: number;
  splice_count: number;
  connection_loss_db: number;
  color: string | null;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

function normalisePath(raw: unknown): LinkPathPoint[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 500).flatMap((item) => {
    const point = (item ?? {}) as { lat?: unknown; lng?: unknown };
    const lat = Number(point.lat);
    const lng = Number(point.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return [];
    return [{ lat, lng }];
  });
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const radius = 6371000;
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Length of the span through its drawn waypoints, or the straight line when none were drawn. */
function routeLengthMeters(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  path: LinkPathPoint[],
): number {
  const points = [
    { lat: fromLat, lng: fromLng },
    ...path,
    { lat: toLat, lng: toLng },
  ];
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += haversineMeters(
      points[index - 1].lat,
      points[index - 1].lng,
      points[index].lat,
      points[index].lng,
    );
  }
  return total;
}

const CORE_COLORS = [
  '#22d3ee',
  '#a78bfa',
  '#f472b6',
  '#fbbf24',
  '#34d399',
  '#60a5fa',
  '#fb7185',
  '#c084fc',
  '#4ade80',
  '#facc15',
  '#38bdf8',
  '#f97316',
];

export const LINK_SELECT = `
  SELECT l.id, l.from_tj_id, l.from_olt_id, l.from_onu_id,
         l.to_tj_id, l.to_olt_id, l.to_onu_id,
         COALESCE(f.code, fo.code, fu.username) AS from_code,
         COALESCE(t.code, o.code, ou.username) AS to_code,
         COALESCE(f.name, fo.name, fu.fibre_id) AS from_name,
         COALESCE(t.name, o.name, ou.fibre_id) AS to_name,
         ST_Y(COALESCE(f.location, fo.location, fu.location)::geometry) AS from_lat,
         ST_X(COALESCE(f.location, fo.location, fu.location)::geometry) AS from_lng,
         ST_Y(COALESCE(t.location, o.location, ou.location)::geometry) AS to_lat,
         ST_X(COALESCE(t.location, o.location, ou.location)::geometry) AS to_lng,
         l.fibre_id, l.cable_type, l.core_count, l.from_core_label, l.to_core_label,
         l.cores, l.tube_sizes, l.path, l.status, l.length_m,
         l.area_id, l.sub_area_id, sa.name AS sub_area_name,
         l.attenuation_db_per_km, l.splice_count, l.connection_loss_db, l.color,
         l.notes, l.created_at, l.updated_at
  FROM tj_links l
  LEFT JOIN tjs f ON f.id = l.from_tj_id
  LEFT JOIN olts fo ON fo.id = l.from_olt_id
  LEFT JOIN onus fu ON fu.id = l.from_onu_id
  LEFT JOIN tjs t ON t.id = l.to_tj_id
  LEFT JOIN olts o ON o.id = l.to_olt_id
  LEFT JOIN onus ou ON ou.id = l.to_onu_id
  LEFT JOIN sub_areas sa ON sa.id = l.sub_area_id`;

function normaliseCores(
  raw: LinkCoreDto[] | undefined,
  count: number,
  legacyFrom?: string | null,
  legacyTo?: string | null,
): LinkCore[] {
  const source: LinkCoreDto[] =
    raw && raw.length > 0
      ? raw
      : Array.from({ length: Math.max(0, Math.min(count, 288)) }, (_value, index) => ({
          index: index + 1,
          label: `Core ${index + 1}`,
          color: CORE_COLORS[index % CORE_COLORS.length],
          fromCoreLabel: index === 0 ? legacyFrom ?? null : null,
          toCoreLabel: index === 0 ? legacyTo ?? null : null,
          lossDb: 0,
        }));

  return source.slice(0, 288).map((row, index) => {
    const fromCoreLabel = row.fromCoreLabel?.trim() || null;
    const toCoreLabel = row.toCoreLabel?.trim() || null;
    return {
      index: row.index ?? index + 1,
      label: row.label?.trim() || `Core ${index + 1}`,
      color: row.color ?? CORE_COLORS[index % CORE_COLORS.length],
      fromCoreLabel,
      toCoreLabel,
      status: fromCoreLabel && toCoreLabel ? 'connected' : 'free',
      lossDb: normaliseLoss(row.lossDb),
    };
  });
}

const MAX_TUBES = 12;

/**
 * Reads the per-tube core counts of a multi-tube cable. A grouping that no
 * longer adds up to the cable's strand count is dropped, so the read side falls
 * back to whole 12-core tubes instead of showing a partial tube.
 */
function normaliseTubeSizes(raw: unknown, coreCount: number): number[] {
  if (!Array.isArray(raw)) return [];
  const sizes = raw
    .slice(0, MAX_TUBES)
    .map((value) => Math.round(Number(value)))
    .filter((size) => Number.isFinite(size) && size > 0);
  if (sizes.length === 0) return [];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return total === coreCount ? sizes : [];
}

function parseStoredCores(value: unknown): LinkCore[] {
  if (!Array.isArray(value)) return [];
  return value.map((item, index) => {
    const entry = (item ?? {}) as Partial<LinkCore>;
    return {
      index: Number(entry.index ?? index + 1),
      label: entry.label ?? `Core ${index + 1}`,
      color: entry.color ?? CORE_COLORS[index % CORE_COLORS.length],
      status: entry.status === 'connected' ? 'connected' : 'free',
      fromCoreLabel: entry.fromCoreLabel ?? null,
      toCoreLabel: entry.toCoreLabel ?? null,
      lossDb: normaliseLoss(entry.lossDb),
    };
  });
}

/**
 * Shifts every drawn bend of the spans touching a device by the same offset
 * the device travelled, then recomputes each span's length from the new route.
 * Runs after the device's own coordinates are saved, so the stored geometry
 * matches wherever the device now sits — for drags, dialog edits and API calls.
 */
export async function shiftLinkPathsForDevice(
  db: QueryExecutor,
  endpoint: { kind: EndpointKind; id: string },
  dLat: number,
  dLng: number,
): Promise<void> {
  if (!Number.isFinite(dLat) || !Number.isFinite(dLng) || (dLat === 0 && dLng === 0)) return;
  const column = `${endpoint.kind}_id`;
  const rows = await db.query<{
    id: string;
    path: unknown;
    from_lat: number | null;
    from_lng: number | null;
    to_lat: number | null;
    to_lng: number | null;
  }>(
    `SELECT l.id, l.path,
            ST_Y(COALESCE(f.location, fo.location, fu.location)::geometry) AS from_lat,
            ST_X(COALESCE(f.location, fo.location, fu.location)::geometry) AS from_lng,
            ST_Y(COALESCE(t.location, o.location, ou.location)::geometry) AS to_lat,
            ST_X(COALESCE(t.location, o.location, ou.location)::geometry) AS to_lng
       FROM tj_links l
       LEFT JOIN tjs f ON f.id = l.from_tj_id
       LEFT JOIN olts fo ON fo.id = l.from_olt_id
       LEFT JOIN onus fu ON fu.id = l.from_onu_id
       LEFT JOIN tjs t ON t.id = l.to_tj_id
       LEFT JOIN olts o ON o.id = l.to_olt_id
       LEFT JOIN onus ou ON ou.id = l.to_onu_id
      WHERE l.from_${column} = $1 OR l.to_${column} = $1`,
    [endpoint.id],
  );

  for (const row of rows) {
    const path = normalisePath(row.path).map((point) => ({
      lat: point.lat + dLat,
      lng: point.lng + dLng,
    }));
    const lengthM =
      row.from_lat !== null && row.from_lng !== null && row.to_lat !== null && row.to_lng !== null
        ? routeLengthMeters(
            Number(row.from_lat),
            Number(row.from_lng),
            Number(row.to_lat),
            Number(row.to_lng),
            path,
          )
        : null;
    await db.query(
      `UPDATE tj_links SET path = $2::jsonb, length_m = $3, updated_at = now() WHERE id = $1`,
      [row.id, JSON.stringify(path), lengthM],
    );
  }
}

@Injectable()
export class LinkService {
  constructor(private readonly db: DatabaseService) {}

  async list() {
    const rows = await this.db.query<LinkRow>(`${LINK_SELECT} ORDER BY l.created_at ASC`);
    return rows.map((row) => this.mapLink(row));
  }

  async get(id: string) {
    const rows = await this.db.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
    if (rows.length === 0) throw new NotFoundException('Fibre link not found');
    return this.mapLink(rows[0]);
  }

  async create(dto: CreateLinkDto, userId: string) {
    return this.db.transaction(async (tx) => {
      const from = await this.resolveEndpoint(tx, dto.fromTjId, dto.fromOltId, dto.fromOnuId, 'from');
      const to = await this.resolveEndpoint(tx, dto.toTjId, dto.toOltId, dto.toOnuId, 'to');
      this.assertDistinct(from, to);

      const cores = normaliseCores(dto.cores, dto.coreCount ?? dto.cores?.length ?? 4, dto.fromCoreLabel, dto.toCoreLabel);
      const primaryFrom = cores.find((core) => core.fromCoreLabel)?.fromCoreLabel ?? null;
      const primaryTo = cores.find((core) => core.toCoreLabel)?.toCoreLabel ?? null;
      const path = normalisePath(dto.path);
      const lengthM = routeLengthMeters(from.lat, from.lng, to.lat, to.lng, path);
      const placement = await resolvePlacement(tx, null, dto.subAreaId);
      const subAreaId = placement.subAreaId;
      // A span filed on the area map takes the area of the devices it joins.
      const areaId = placement.areaId ?? from.area_id ?? to.area_id ?? null;
      // A subscriber needs a matching PON technology and a free ONU slot on the
      // port this span lands on.
      await this.assertPonCapacity(tx, from, to, cores);

      const rows = await tx.query<{ id: string }>(
        `INSERT INTO tj_links (from_tj_id, from_olt_id, from_onu_id,
                               to_tj_id, to_olt_id, to_onu_id,
                               fibre_id, cable_type, core_count, from_core_label, to_core_label,
                               cores, tube_sizes, status, notes, created_by, path, length_m,
                               attenuation_db_per_km, splice_count, connection_loss_db, color,
                               sub_area_id, area_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15,
                 $16, $17::jsonb, $18, $19, $20, $21, $22, $23, $24)
         RETURNING id`,
        [
          from.kind === 'tj' ? from.id : null,
          from.kind === 'olt' ? from.id : null,
          from.kind === 'onu' ? from.id : null,
          to.kind === 'tj' ? to.id : null,
          to.kind === 'olt' ? to.id : null,
          to.kind === 'onu' ? to.id : null,
          dto.fibreId.trim(),
          dto.cableType?.trim() || null,
          cores.length,
          primaryFrom,
          primaryTo,
          JSON.stringify(cores),
          JSON.stringify(normaliseTubeSizes(dto.tubeSizes, cores.length)),
          dto.status ?? 'active',
          dto.notes?.trim() || null,
          userId,
          JSON.stringify(path),
          lengthM,
          dto.attenuationDbPerKm ?? 0.5,
          dto.spliceCount ?? 2,
          dto.connectionLossDb ?? 0.2,
          dto.color ?? null,
          subAreaId,
          areaId,
        ],
      );

      const createdId = rows[0].id;
      await this.syncDeviceCores(tx, createdId, from, cores.map((core) => core.fromCoreLabel));
      await this.syncDeviceCores(tx, createdId, to, cores.map((core) => core.toCoreLabel));
      await this.syncOnuCores(tx, createdId, from, cores.map((core) => core.fromCoreLabel));
      await this.syncOnuCores(tx, createdId, to, cores.map((core) => core.toCoreLabel));
      await this.syncTjUserFibres(tx, createdId, from, to, cores, []);
      // Patching a drop cable provisions the subscriber: the OLT hands it a VLAN.
      await this.provisionOnuVlan(tx, from);
      await this.provisionOnuVlan(tx, to);

      const created = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [createdId]);
      return mapLinkRow(created[0]);
    });
  }

  async update(id: string, dto: UpdateLinkDto) {
    return this.db.transaction(async (tx) => {
      const current = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
      if (current.length === 0) throw new NotFoundException('Fibre link not found');
      const row = current[0];
      const from = await this.endpointForRow(tx, row, 'from');
      const to = await this.endpointForRow(tx, row, 'to');

      const existingCores = parseStoredCores(row.cores);
      let cores: LinkCore[];
      if (dto.cores !== undefined || dto.coreCount !== undefined) {
        cores = normaliseCores(
          dto.cores,
          dto.coreCount ?? row.core_count,
          dto.fromCoreLabel !== undefined ? dto.fromCoreLabel : row.from_core_label,
          dto.toCoreLabel !== undefined ? dto.toCoreLabel : row.to_core_label,
        );
      } else if (dto.fromCoreLabel !== undefined || dto.toCoreLabel !== undefined) {
        const nextFrom = dto.fromCoreLabel !== undefined ? dto.fromCoreLabel?.trim() || null : row.from_core_label;
        const nextTo = dto.toCoreLabel !== undefined ? dto.toCoreLabel?.trim() || null : row.to_core_label;
        cores =
          existingCores.length > 0
            ? existingCores.map((core, index) =>
                index === 0
                  ? {
                      ...core,
                      fromCoreLabel: nextFrom,
                      toCoreLabel: nextTo,
                      status: nextFrom && nextTo ? 'connected' : 'free',
                    }
                  : core,
              )
            : normaliseCores(undefined, row.core_count || 1, nextFrom, nextTo);
      } else {
        cores = existingCores;
      }

      const path = dto.path !== undefined ? normalisePath(dto.path) : normalisePath(row.path);
      const lengthM = routeLengthMeters(from.lat, from.lng, to.lat, to.lng, path);
      const placement = await resolvePlacement(
        tx,
        null,
        dto.subAreaId !== undefined ? dto.subAreaId : row.sub_area_id,
      );
      const subAreaId = placement.subAreaId;
      const areaId = placement.areaId ?? row.area_id ?? from.area_id ?? to.area_id ?? null;
      // Re-patching an ONU must still leave its PON port within its ONU limit.
      await this.assertPonCapacity(tx, from, to, cores, id);
      const fibreId = dto.fibreId?.trim() || row.fibre_id;

      await tx.query(
        `UPDATE tj_links SET
           fibre_id = $2,
           cable_type = $3,
           core_count = $4,
           from_core_label = $5,
           to_core_label = $6,
           cores = $7::jsonb,
           status = $8,
           notes = $9,
           path = $10::jsonb,
           length_m = $11,
           attenuation_db_per_km = $12,
           splice_count = $13,
           connection_loss_db = $14,
           color = $15,
           sub_area_id = $16,
           tube_sizes = $17::jsonb,
           area_id = $18,
           updated_at = now()
         WHERE id = $1`,
        [
          id,
          fibreId,
          dto.cableType !== undefined ? dto.cableType?.trim() || null : row.cable_type,
          cores.length,
          cores.find((core) => core.fromCoreLabel)?.fromCoreLabel ?? null,
          cores.find((core) => core.toCoreLabel)?.toCoreLabel ?? null,
          JSON.stringify(cores),
          dto.status ?? row.status,
          dto.notes !== undefined ? dto.notes?.trim() || null : row.notes,
          JSON.stringify(path),
          lengthM,
          dto.attenuationDbPerKm ?? row.attenuation_db_per_km ?? 0.5,
          dto.spliceCount ?? row.splice_count ?? 2,
          dto.connectionLossDb ?? row.connection_loss_db ?? 0.2,
          dto.color !== undefined ? dto.color : row.color,
          subAreaId,
          JSON.stringify(
            dto.tubeSizes !== undefined
              ? normaliseTubeSizes(dto.tubeSizes, cores.length)
              : normaliseTubeSizes(row.tube_sizes, cores.length),
          ),
          areaId,
        ],
      );

      await this.syncDeviceCores(tx, id, from, cores.map((core) => core.fromCoreLabel));
      await this.syncDeviceCores(tx, id, to, cores.map((core) => core.toCoreLabel));
      await this.syncOnuCores(tx, id, from, cores.map((core) => core.fromCoreLabel));
      await this.syncOnuCores(tx, id, to, cores.map((core) => core.toCoreLabel));
      const candidateTjIds = [row.from_tj_id, row.to_tj_id].filter(
        (tjId): tjId is string => Boolean(tjId),
      );
      await this.syncTjUserFibres(tx, id, from, to, cores, candidateTjIds);
      await this.provisionOnuVlan(tx, from);
      await this.provisionOnuVlan(tx, to);

      // When the link status changes to/from 'cut', immediately propagate the
      // down/up state to the connected device cores so they reflect it right away.
      const newStatus = dto.status ?? row.status;
      const oldStatus = row.status;
      if (newStatus !== oldStatus && (newStatus === 'cut' || oldStatus === 'cut')) {
        const targetCoreStatus = newStatus === 'cut' ? 'damaged' : 'in_use';
        await this.propagateLinkStatusToCores(tx, id, from, cores.map((c) => c.fromCoreLabel), targetCoreStatus);
        await this.propagateLinkStatusToCores(tx, id, to, cores.map((c) => c.toCoreLabel), targetCoreStatus);
      }

      const updated = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
      return mapLinkRow(updated[0]);
    });
  }

  async remove(id: string) {
    return this.db.transaction(async (tx) => {
      const rows = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
      if (rows.length === 0) throw new NotFoundException('Fibre link not found');
      const row = rows[0];

      await tx.query('DELETE FROM tj_links WHERE id = $1', [id]);

      const from = await this.endpointForRow(tx, row, 'from').catch(() => null);
      const to = await this.endpointForRow(tx, row, 'to').catch(() => null);
      if (from) await this.syncDeviceCores(tx, id, from, []);
      if (to) await this.syncDeviceCores(tx, id, to, []);
      if (from) await this.syncOnuCores(tx, id, from, []);
      if (to) await this.syncOnuCores(tx, id, to, []);
      // A dropped ONU may lose its PON port — re-balance its VLAN afterwards.
      if (from) await this.provisionOnuVlan(tx, from);
      if (to) await this.provisionOnuVlan(tx, to);
      const candidateTjIds = [row.from_tj_id, row.to_tj_id].filter(
        (tjId): tjId is string => Boolean(tjId),
      );
      await this.removeAutoUserFibres(tx, id, candidateTjIds);
      return { ok: true, id };
    });
  }

  private async resolveEndpoint(
    db: QueryExecutor,
    tjId: string | undefined,
    oltId: string | undefined,
    onuId: string | undefined,
    side: 'from' | 'to',
  ): Promise<Endpoint> {
    const chosen = [tjId, oltId, onuId].filter(Boolean).length;
    if (chosen !== 1) {
      throw new BadRequestException(
        `Pick one ${side} device: a TJ, an OLT or an ONU.`,
      );
    }
    const endpoint = tjId
      ? await db.query<Endpoint>(
                      `SELECT 'tj'::text AS kind, id, code, name, area_id,
                  ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
             FROM tjs WHERE id = $1`,
          [tjId],
        )
      : oltId
        ? await db.query<Endpoint>(
            `SELECT 'olt'::text AS kind, id, code, name, area_id,
                    ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
               FROM olts WHERE id = $1`,
            [oltId],
          )
        : await db.query<Endpoint>(
            `SELECT 'onu'::text AS kind, id, username AS code, fibre_id AS name, area_id,
                    ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
               FROM onus WHERE id = $1`,
            [onuId],
          );
    if (endpoint.length === 0) {
      throw new NotFoundException(`The ${side} device no longer exists.`);
    }
    if (endpoint[0].lat === null || endpoint[0].lng === null) {
      throw new BadRequestException(
        endpoint[0].kind === 'onu'
          ? `Place ONU ${endpoint[0].code} on the map before linking it.`
          : endpoint[0].kind === 'olt'
            ? `Place ${endpoint[0].code} on the map before linking it.`
            : `Set a map position for ${endpoint[0].code} before linking it.`,
      );
    }
    return {
      ...endpoint[0],
      lat: Number(endpoint[0].lat),
      lng: Number(endpoint[0].lng),
    };
  }

  private async endpointForRow(db: QueryExecutor, row: LinkRow, side: 'from' | 'to'): Promise<Endpoint> {
    if (side === 'from') {
      return this.resolveEndpoint(
        db,
        row.from_tj_id ?? undefined,
        row.from_olt_id ?? undefined,
        row.from_onu_id ?? undefined,
        'from',
      );
    }
    return this.resolveEndpoint(
      db,
      row.to_tj_id ?? undefined,
      row.to_olt_id ?? undefined,
      row.to_onu_id ?? undefined,
      'to',
    );
  }

  private assertDistinct(from: Endpoint, to: Endpoint) {
    if (from.kind === to.kind && from.id === to.id) {
      throw new BadRequestException('A device cannot be linked to itself.');
    }
  }

  /** An ONU takes the VLAN of the PON port serving it once its drop cable is patched in. */
  private async provisionOnuVlan(db: QueryExecutor, endpoint: Endpoint) {
    if (endpoint.kind !== 'onu') return;
    await syncOnuPonVlan(db, endpoint.id);
  }

  /**
   * A span joins devices to the PON tree. Patching a drop cable puts a
   * subscriber on the port at the head of its chain, and linking an OLT port
   * hands it a whole downstream branch, so the new spans are simulated first:
   * every ONU they newly reach must match the port's PON technology and fit
   * within its ONU limit.
   */
  private async assertPonCapacity(
    db: QueryExecutor,
    from: Endpoint,
    to: Endpoint,
    cores: LinkCore[],
    linkId?: string,
  ) {
    await assertPonAssignment(db, {
      id: linkId ?? `${from.kind}:${from.id}->${to.kind}:${to.id}`,
      fromTjId: from.kind === 'tj' ? from.id : null,
      fromOltId: from.kind === 'olt' ? from.id : null,
      fromOnuId: from.kind === 'onu' ? from.id : null,
      toTjId: to.kind === 'tj' ? to.id : null,
      toOltId: to.kind === 'olt' ? to.id : null,
      toOnuId: to.kind === 'onu' ? to.id : null,
      fromCoreLabel: cores.find((core) => core.fromCoreLabel)?.fromCoreLabel ?? null,
      toCoreLabel: cores.find((core) => core.toCoreLabel)?.toCoreLabel ?? null,
      cores: cores.map((core) => ({
        fromCoreLabel: core.fromCoreLabel,
        toCoreLabel: core.toCoreLabel,
      })),
    });
  }

  /** Marks the mapped joint cores in use on this link, and frees the ones it no longer carries. */
  private async syncDeviceCores(
    db: QueryExecutor,
    linkId: string,
    endpoint: Endpoint | null,
    labels: (string | null)[],
  ) {
    if (!endpoint || endpoint.kind !== 'tj') return;
    const wanted = new Set(labels.filter((label): label is string => Boolean(label)));
    const rows = await db.query<{
      cores: unknown;
      output_cores: unknown;
      splitter: unknown;
      splitters: unknown;
    }>('SELECT cores, output_cores, splitter, splitters FROM tjs WHERE id = $1', [endpoint.id]);
    if (rows.length === 0) return;
    const row = rows[0];

    const apply = (value: unknown) => {
      const list = Array.isArray(value) ? value : [];
      let changed = false;
      const next = list.map((item) => {
        const core = (item ?? {}) as Record<string, unknown> & { label?: string; status?: string; connectedLinkId?: string };
        const isMapped = Boolean(core.label) && wanted.has(String(core.label));
        const ownedHere = core.connectedLinkId === linkId;
        if (isMapped && core.status !== 'in_use') {
          changed = true;
          return { ...core, status: 'in_use', connectedLinkId: linkId };
        }
        if (isMapped && ownedHere !== true) {
          changed = true;
          return { ...core, status: 'in_use', connectedLinkId: linkId };
        }
        if (!isMapped && ownedHere) {
          changed = true;
          const { connectedLinkId: _drop, ...rest } = core;
          return { ...rest, status: 'free' };
        }
        return core;
      });
      return changed ? next : null;
    };
    // Splitter legs live in their own JSON too; the map's port picker reads
    // those statuses, so a cable on a leg has to show there as well.
    const applySplitterOutputs = (value: unknown): Record<string, unknown> | null => {
      if (!value || typeof value !== 'object') return null;
      const splitter = value as Record<string, unknown>;
      const outputs = apply(splitter.outputs);
      return outputs ? { ...splitter, outputs } : null;
    };

    const cores = apply(row.cores);
    const outputCores = apply(row.output_cores);
    const splitter = applySplitterOutputs(row.splitter);
    let splitters: unknown[] | null = null;
    if (Array.isArray(row.splitters)) {
      let changed = false;
      splitters = row.splitters.map((item) => {
        const updated = applySplitterOutputs(item);
        if (updated) changed = true;
        return updated ?? item;
      });
      if (!changed) splitters = null;
    }
    if (!cores && !outputCores && !splitter && !splitters) return;

    await db.query(
      `UPDATE tjs SET cores = $2::jsonb, output_cores = $3::jsonb,
                      splitter = $4::jsonb, splitters = $5::jsonb, updated_at = now()
       WHERE id = $1`,
      [
        endpoint.id,
        JSON.stringify(cores ?? row.cores ?? []),
        JSON.stringify(outputCores ?? row.output_cores ?? []),
        JSON.stringify(splitter ?? row.splitter ?? { enabled: false, ratio: null, outputs: [] }),
        JSON.stringify(splitters ?? row.splitters ?? []),
      ],
    );
  }

  /**
   * Frees or marks this ONU's single PON input port. Any ONU-side core mapped on
   * this link is that one port, so labels only decide whether it is connected.
   */
  private async syncOnuCores(
    db: QueryExecutor,
    linkId: string,
    endpoint: Endpoint | null,
    labels: (string | null)[],
  ) {
    if (!endpoint || endpoint.kind !== 'onu') return;
    const mapped = labels.some(Boolean);
    const rows = await db.query<{ cores: unknown }>('SELECT cores FROM onus WHERE id = $1', [
      endpoint.id,
    ]);
    if (rows.length === 0) return;
    const list = Array.isArray(rows[0].cores) ? (rows[0].cores as Record<string, unknown>[]) : [];
    const owner = list.find((core) => typeof core.connectedLinkId === 'string');
    const port = (status: string, connectedLinkId?: string) => ({
      ...(connectedLinkId ? { connectedLinkId } : {}),
      label: ONU_PORT_LABEL,
      status,
    });
    const next = mapped
      ? [port('in_use', linkId)]
      : owner && owner.connectedLinkId !== linkId
        ? [port(String(owner.status ?? 'in_use'), String(owner.connectedLinkId))]
        : [port('free')];
    if (JSON.stringify(next) === JSON.stringify(list)) return;
    await db.query('UPDATE onus SET cores = $2::jsonb, updated_at = now() WHERE id = $1', [
      endpoint.id,
      JSON.stringify(next),
    ]);
  }

  /**
   * Propagates the link's operational status to the connected device cores.
   * When a link is cut, cores it owns are flipped to 'damaged' so the UI
   * immediately shows the fault. When restored to 'active', they go back to
   * 'in_use'. Only cores that are already owned by this link are touched.
   */
  private async propagateLinkStatusToCores(
    db: QueryExecutor,
    linkId: string,
    endpoint: Endpoint | null,
    labels: (string | null)[],
    coreStatus: 'damaged' | 'in_use',
  ) {
    if (!endpoint) return;
    const wanted = new Set(labels.filter((l): l is string => Boolean(l)));
    if (wanted.size === 0) return;

    if (endpoint.kind === 'tj') {
      const rows = await db.query<{
        cores: unknown;
        output_cores: unknown;
        splitter: unknown;
        splitters: unknown;
      }>('SELECT cores, output_cores, splitter, splitters FROM tjs WHERE id = $1', [endpoint.id]);
      if (rows.length === 0) return;
      const row = rows[0];

      const applyStatus = (value: unknown) => {
        const list = Array.isArray(value) ? value : [];
        let changed = false;
        const next = list.map((item) => {
          const core = (item ?? {}) as Record<string, unknown> & {
            label?: string;
            status?: string;
            connectedLinkId?: string;
          };
          if (
            core.connectedLinkId === linkId &&
            Boolean(core.label) &&
            wanted.has(String(core.label)) &&
            core.status !== coreStatus
          ) {
            changed = true;
            return { ...core, status: coreStatus };
          }
          return core;
        });
        return changed ? next : null;
      };

      const applyStatusSplitter = (value: unknown): Record<string, unknown> | null => {
        if (!value || typeof value !== 'object') return null;
        const sp = value as Record<string, unknown>;
        const outputs = applyStatus(sp.outputs);
        return outputs ? { ...sp, outputs } : null;
      };

      const cores = applyStatus(row.cores);
      const outputCores = applyStatus(row.output_cores);
      const splitter = applyStatusSplitter(row.splitter);
      let splitters: unknown[] | null = null;
      if (Array.isArray(row.splitters)) {
        let changed = false;
        splitters = row.splitters.map((item) => {
          const updated = applyStatusSplitter(item);
          if (updated) changed = true;
          return updated ?? item;
        });
        if (!changed) splitters = null;
      }
      if (!cores && !outputCores && !splitter && !splitters) return;
      await db.query(
        `UPDATE tjs SET cores = $2::jsonb, output_cores = $3::jsonb,
                        splitter = $4::jsonb, splitters = $5::jsonb, updated_at = now()
         WHERE id = $1`,
        [
          endpoint.id,
          JSON.stringify(cores ?? row.cores ?? []),
          JSON.stringify(outputCores ?? row.output_cores ?? []),
          JSON.stringify(splitter ?? row.splitter ?? { enabled: false, ratio: null, outputs: [] }),
          JSON.stringify(splitters ?? row.splitters ?? []),
        ],
      );
      return;
    }

    if (endpoint.kind === 'onu') {
      const rows = await db.query<{ cores: unknown }>('SELECT cores FROM onus WHERE id = $1', [endpoint.id]);
      if (rows.length === 0) return;
      const list = Array.isArray(rows[0].cores) ? (rows[0].cores as Record<string, unknown>[]) : [];
      const owned = list.find((core) => core.connectedLinkId === linkId);
      if (!owned || owned.status === coreStatus) return;
      await db.query('UPDATE onus SET cores = $2::jsonb, updated_at = now() WHERE id = $1', [
        endpoint.id,
        JSON.stringify([{ label: ONU_PORT_LABEL, status: coreStatus, connectedLinkId: linkId }]),
      ]);
    }
  }

  /**
   * When a link patches an ONU onto a joint's splitter leg, the drop cable is
   * recorded on the joint as a user fibre joined to that leg, mirroring the
   * ONU cores the link carries. Fibres created here are owned by the link
   * (id prefix `uf-link-<linkId>-`) and are dropped when it stops carrying them.
   */
  private async syncTjUserFibres(
    db: QueryExecutor,
    linkId: string,
    from: Endpoint,
    to: Endpoint,
    cores: LinkCore[],
    previousTjIds: string[],
  ) {
    const prefix = `uf-link-${linkId}-`;
    const pairs: { tj: Endpoint; onu: Endpoint; tjSide: 'from' | 'to' }[] = [];
    if (from.kind === 'tj' && to.kind === 'onu') pairs.push({ tj: from, onu: to, tjSide: 'from' });
    if (to.kind === 'tj' && from.kind === 'onu') pairs.push({ tj: to, onu: from, tjSide: 'to' });

    const touched = new Set<string>();
    for (const { tj, onu, tjSide } of pairs) {
      const tjRows = await db.query<{ splitter: unknown; splitters: unknown; user_fibres: unknown }>(
        'SELECT splitter, splitters, user_fibres FROM tjs WHERE id = $1',
        [tj.id],
      );
      if (tjRows.length === 0) continue;
      const row = tjRows[0];
      touched.add(tj.id);

      const legLabels = new Set<string>();
      const collectLegs = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const outputs = (value as { outputs?: unknown }).outputs;
        if (!Array.isArray(outputs)) return;
        for (const output of outputs) {
          const label = (output as { label?: unknown } | null)?.label;
          if (typeof label === 'string' && label) legLabels.add(label);
        }
      };
      collectLegs(row.splitter);
      if (Array.isArray(row.splitters)) row.splitters.forEach(collectLegs);

      const groups = new Map<string, { strandIndex: number; onuLabel: string }[]>();
      if (legLabels.size > 0) {
        cores.forEach((core, index) => {
          const tjLabel = tjSide === 'from' ? core.fromCoreLabel : core.toCoreLabel;
          const onuLabel = tjSide === 'from' ? core.toCoreLabel : core.fromCoreLabel;
          if (!tjLabel || !onuLabel || !legLabels.has(tjLabel)) return;
          const strands = groups.get(tjLabel) ?? [];
          strands.push({ strandIndex: index + 1, onuLabel });
          groups.set(tjLabel, strands);
        });
      }

      const existing = Array.isArray(row.user_fibres)
        ? (row.user_fibres as Record<string, unknown>[])
        : [];
      const next = existing.filter((fibre) => !String(fibre.id ?? '').startsWith(prefix));
      const previousOwned = new Map(
        existing
          .filter((fibre) => String(fibre.id ?? '').startsWith(prefix))
          .map((fibre) => [String(fibre.id), fibre]),
      );

      if (groups.size > 0) {
        const onuRows = await db.query<{ cores: unknown }>('SELECT cores FROM onus WHERE id = $1', [
          onu.id,
        ]);
        const onuCoreByLabel = new Map<string, { label?: string; color?: string }>();
        if (onuRows.length > 0 && Array.isArray(onuRows[0].cores)) {
          for (const core of onuRows[0].cores) {
            const entry = (core ?? {}) as { label?: unknown; color?: unknown };
            if (typeof entry.label === 'string' && entry.label) {
              onuCoreByLabel.set(entry.label, {
                label: entry.label,
                color: typeof entry.color === 'string' ? entry.color : undefined,
              });
            }
          }
        }

        for (const [tjLabel, strands] of groups) {
          const id = `${prefix}${strands[0].strandIndex}`;
          const previous = previousOwned.get(id) ?? null;
          const fibreCores = strands.map((strand, coreIndex) => {
            const onuCore = onuCoreByLabel.get(strand.onuLabel);
            return {
              coreIndex: coreIndex + 1,
              label: onuCore?.label ?? strand.onuLabel,
              color: onuCore?.color ?? '#0284c7',
              status: 'in_use',
              connectedToOutputCore: true,
            };
          });
          const baseLabel =
            previous && typeof previous.label === 'string' && previous.label
              ? previous.label
              : onu.code;
          let label = baseLabel;
          let suffix = 2;
          while (
            next.some(
              (fibre) => fibre.outputCoreLabel === tjLabel && fibre.label === label,
            )
          ) {
            label = `${baseLabel}-${suffix}`;
            suffix += 1;
          }
          next.push({
            id,
            outputCoreLabel: tjLabel,
            label,
            color: previous && typeof previous.color === 'string' ? previous.color : '#0284c7',
            coreCount: fibreCores.length,
            connectedCoreIndex: 1,
            cores: fibreCores,
          });
        }
      }

      if (JSON.stringify(next) === JSON.stringify(existing)) continue;
      await db.query('UPDATE tjs SET user_fibres = $2::jsonb, updated_at = now() WHERE id = $1', [
        tj.id,
        JSON.stringify(next),
      ]);
    }

    // Joints that still hold this link's fibres (e.g. previous endpoint TJ) but no longer carry them.
    const staleIds = [...new Set(previousTjIds)].filter((tjId) => !touched.has(tjId));
    if (staleIds.length === 0) return;
    await this.removeAutoUserFibres(db, linkId, staleIds);
  }

  /** Drops the user fibres a link auto-created, on the candidate joints that held them. */
  private async removeAutoUserFibres(db: QueryExecutor, linkId: string, candidateTjIds: string[]) {
    if (candidateTjIds.length === 0) return;
    const prefix = `uf-link-${linkId}-`;
    const rows = await db.query<{ id: string; user_fibres: unknown }>(
      'SELECT id, user_fibres FROM tjs WHERE id = ANY($1::uuid[])',
      [candidateTjIds],
    );
    for (const row of rows) {
      const list = Array.isArray(row.user_fibres) ? (row.user_fibres as Record<string, unknown>[]) : [];
      const next = list.filter((fibre) => !String(fibre.id ?? '').startsWith(prefix));
      if (next.length === list.length) continue;
      await db.query('UPDATE tjs SET user_fibres = $2::jsonb, updated_at = now() WHERE id = $1', [
        row.id,
        JSON.stringify(next),
      ]);
    }
  }

  private mapLink(row: LinkRow) {
    return mapLinkRow(row);
  }
}

export function mapLinkRow(row: LinkRow) {
    const cores = parseStoredCores(row.cores);
    return {
      id: row.id,
      fromKind: (row.from_olt_id ? 'olt' : row.from_onu_id ? 'onu' : 'tj') as EndpointKind,
      toKind: (row.to_olt_id ? 'olt' : row.to_onu_id ? 'onu' : 'tj') as EndpointKind,
      fromTjId: row.from_tj_id,
      fromOltId: row.from_olt_id,
      fromOnuId: row.from_onu_id,
      toTjId: row.to_tj_id,
      toOltId: row.to_olt_id,
      toOnuId: row.to_onu_id,
      fromCode: row.from_code,
      toCode: row.to_code,
      fromName: row.from_name,
      toName: row.to_name,
      fromLat: Number(row.from_lat),
      fromLng: Number(row.from_lng),
      toLat: Number(row.to_lat),
      toLng: Number(row.to_lng),
      fibreId: row.fibre_id,
      cableType: row.cable_type,
      coreCount: row.core_count,
      tubeSizes: normaliseTubeSizes(row.tube_sizes, cores.length),
      fromCoreLabel: row.from_core_label ?? null,
      toCoreLabel: row.to_core_label ?? null,
      cores,
      path: normalisePath(row.path),
      areaId: row.area_id,
      subAreaId: row.sub_area_id,
      subAreaName: row.sub_area_name,
      status: row.status,
      lengthM: row.length_m === null ? null : Number(row.length_m),
      attenuationDbPerKm:
        row.attenuation_db_per_km === null || row.attenuation_db_per_km === undefined
          ? 0.5
          : Number(row.attenuation_db_per_km),
      spliceCount:
        row.splice_count === null || row.splice_count === undefined
          ? 2
          : Number(row.splice_count),
      connectionLossDb:
        row.connection_loss_db === null || row.connection_loss_db === undefined
          ? 0.2
          : Number(row.connection_loss_db),
      color: row.color ?? null,
      notes: row.notes,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
}

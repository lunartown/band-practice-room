// Dispatcher 통합 테스트 — 실제 Postgres 가 필요하다.
// 트리거(전이 감지)·매칭 SQL(대상/시간대/인원/연속시간/중복 제외)·멱등성을 한 번에 검증한다.
//
// 실행: 로컬에 테스트용 Postgres 를 띄우고
//   RUN_DB_TESTS=1 DATABASE_URL=postgres://user:pw@127.0.0.1:5432/db DATABASE_SSL=false npm test
// DB 가 없는 CI 에서는 자동으로 skip 된다(공유/운영 DB 에는 절대 붙지 않는다).
import { DatabaseService } from '../database/database.service.js';
import {
  CandidateRow,
  NotificationDispatcher,
  coalesceDeviceCandidates,
} from './dispatcher.service.js';

const runDbTests = process.env.RUN_DB_TESTS === '1';
const describeDb = runDbTests ? describe : describe.skip;

describe('coalesceDeviceCandidates', () => {
  function candidate(input: Partial<CandidateRow>): CandidateRow {
    return {
      subscription_id: '1',
      device_id: '1',
      device_token: 'token-1',
      studio_id: '1',
      studio_name: '홍대합주실',
      room_id: '1',
      room_name: 'A룸',
      slot_date: '2099-01-01',
      slot_start_time: '19:00:00',
      min_duration: 1,
      ...input,
    };
  }

  it('같은 디바이스의 같은 슬롯은 구독 id가 가장 작은 후보만 발송 대상으로 남긴다', () => {
    const result = coalesceDeviceCandidates([
      candidate({ subscription_id: '12' }),
      candidate({ subscription_id: '10' }),
      candidate({ subscription_id: '11' }),
    ]);

    expect(result.pushCandidates.map((c) => c.candidate.subscription_id)).toEqual(['10']);
    expect(result.pushCandidates.map((c) => c.slotCount)).toEqual([1]);
    expect(result.skippedCandidates.map((c) => c.subscription_id)).toEqual(['11', '12']);
  });

  it('같은 디바이스의 여러 슬롯도 푸시 1건으로 묶고 대표 슬롯은 가장 빠른 슬롯으로 고른다', () => {
    const result = coalesceDeviceCandidates([
      candidate({ subscription_id: '1', room_id: '2', slot_start_time: '20:00:00' }),
      candidate({ subscription_id: '1', room_id: '1', slot_start_time: '19:00:00' }),
      candidate({ subscription_id: '2', room_id: '1', slot_start_time: '19:00:00' }),
    ]);

    expect(result.pushCandidates).toHaveLength(1);
    expect(result.pushCandidates[0].candidate).toMatchObject({
      subscription_id: '1',
      room_id: '1',
      slot_start_time: '19:00:00',
    });
    expect(result.pushCandidates[0].slotCount).toBe(2);
    expect(result.skippedCandidates.map((c) => c.room_id)).toEqual(['1', '2']);
  });

  it('디바이스가 다르면 같은 슬롯이어도 각각 발송한다', () => {
    const result = coalesceDeviceCandidates([
      candidate({ subscription_id: '1', device_id: '1', device_token: 'token-1' }),
      candidate({ subscription_id: '2', device_id: '2', device_token: 'token-2' }),
    ]);

    expect(result.pushCandidates.map((c) => c.candidate.subscription_id)).toEqual(['1', '2']);
    expect(result.skippedCandidates).toHaveLength(0);
  });
});

describeDb('NotificationDispatcher (integration)', () => {
  let db: DatabaseService;
  let dispatcher: NotificationDispatcher;

  // beforeAll 에서 채우는 고정 fixture.
  let areaId: number;
  let otherAreaId: number;
  let studioId: number;
  let otherStudioId: number;
  let roomId: number; // capacity_max 4, studioId 소속
  let otherRoomId: number; // otherStudioId 소속
  let futureDate: string; // KST 기준 미래 날짜(필터 통과 보장)

  // beforeAll 전용: base fixture(area/studio/room)까지 싹 비워 재실행에도 멱등하게 만든다.
  async function reset() {
    await db.query(
      `TRUNCATE notification_deliveries, slot_available_events, notification_subscriptions,
                devices, slots, studio_areas, rooms, studios, areas RESTART IDENTITY CASCADE`,
    );
  }

  // 슬롯을 AVAILABLE 로 INSERT → 트리거가 이벤트를 만든다(실제 경로).
  async function insertAvailableSlot(room: number, date: string, start: string, end: string) {
    await db.query(
      `INSERT INTO slots (room_id, date, start_time, end_time, status, price_source, scraped_at)
       VALUES ($1, $2, $3, $4, 'AVAILABLE', 'UNKNOWN', NOW())`,
      [room, date, start, end],
    );
  }

  async function createDevice(token: string): Promise<number> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO devices (install_id, device_token, platform) VALUES ($1, $1, 'ios') RETURNING id`,
      [token],
    );
    return Number(r.rows[0].id);
  }

  async function createSubscription(input: {
    deviceId: number;
    studioIds?: number[] | null;
    areaIds?: number[] | null;
    dates: string[];
    timeWindows?: Array<{ from: string; to: string }>;
    minDuration?: number;
    minCapacity?: number | null;
  }): Promise<number> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO notification_subscriptions
         (device_id, studio_ids, area_ids, dates, time_windows, min_duration, min_capacity)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING id`,
      [
        input.deviceId,
        input.studioIds ?? null,
        input.areaIds ?? null,
        input.dates,
        JSON.stringify(input.timeWindows ?? []),
        input.minDuration ?? 1,
        input.minCapacity ?? null,
      ],
    );
    return Number(r.rows[0].id);
  }

  beforeAll(async () => {
    process.env.DATABASE_URL ??=
      'postgres://notif_test:notif_test@127.0.0.1:5432/notif_test';
    process.env.DATABASE_SSL = 'false';
    db = new DatabaseService();
    dispatcher = new NotificationDispatcher(db as never);

    await reset();

    const area = await db.query<{ id: string }>(
      `INSERT INTO areas (slug, name, "order") VALUES ('hongdae', '홍대', 1) RETURNING id`,
    );
    areaId = Number(area.rows[0].id);
    const otherArea = await db.query<{ id: string }>(
      `INSERT INTO areas (slug, name, "order") VALUES ('gangnam', '강남', 2) RETURNING id`,
    );
    otherAreaId = Number(otherArea.rows[0].id);

    const studio = await db.query<{ id: string }>(
      `INSERT INTO studios (name, primary_area_id, is_active) VALUES ('홍대합주실', $1, true) RETURNING id`,
      [areaId],
    );
    studioId = Number(studio.rows[0].id);
    const otherStudio = await db.query<{ id: string }>(
      `INSERT INTO studios (name, primary_area_id, is_active) VALUES ('강남합주실', $1, true) RETURNING id`,
      [otherAreaId],
    );
    otherStudioId = Number(otherStudio.rows[0].id);

    await db.query(`INSERT INTO studio_areas (studio_id, area_id) VALUES ($1, $2)`, [studioId, areaId]);
    await db.query(`INSERT INTO studio_areas (studio_id, area_id) VALUES ($1, $2)`, [
      otherStudioId,
      otherAreaId,
    ]);

    const room = await db.query<{ id: string }>(
      `INSERT INTO rooms (studio_id, name, capacity_max, is_active) VALUES ($1, 'A룸', 4, true) RETURNING id`,
      [studioId],
    );
    roomId = Number(room.rows[0].id);
    const otherRoom = await db.query<{ id: string }>(
      `INSERT INTO rooms (studio_id, name, capacity_max, is_active) VALUES ($1, 'B룸', 8, true) RETURNING id`,
      [otherStudioId],
    );
    otherRoomId = Number(otherRoom.rows[0].id);
    await db.query(
      `INSERT INTO room_type_assignments (room_id, room_type_id, is_primary, source)
       SELECT r.id, rt.id, true, 'MANUAL' FROM rooms r, room_types rt WHERE rt.slug = 'band'`,
    );

    const fd = await db.query<{ d: string }>(
      `SELECT ((NOW() AT TIME ZONE 'Asia/Seoul')::date + 7)::text AS d`,
    );
    futureDate = fd.rows[0].d;
  });

  afterAll(async () => {
    if (db) await db.onModuleDestroy();
  });

  // 각 테스트는 슬롯/이벤트/구독/디바이스/딜리버리만 비우고 area/studio/room 은 유지한다.
  beforeEach(async () => {
    await db.query(
      `TRUNCATE notification_deliveries, slot_available_events, notification_subscriptions,
                devices, slots RESTART IDENTITY CASCADE`,
    );
  });

  describe('trg_slot_available 트리거', () => {
    it('UNAVAILABLE 삽입은 이벤트를 만들지 않고, AVAILABLE 로 전이할 때만 만든다', async () => {
      await db.query(
        `INSERT INTO slots (room_id, date, start_time, end_time, status, price_source, scraped_at)
         VALUES ($1, $2, '19:00', '20:00', 'UNAVAILABLE', 'UNKNOWN', NOW())`,
        [roomId, futureDate],
      );
      let cnt = await db.query<{ c: string }>(`SELECT count(*) c FROM slot_available_events`);
      expect(Number(cnt.rows[0].c)).toBe(0);

      // UNAVAILABLE → AVAILABLE 전이
      await db.query(
        `UPDATE slots SET status = 'AVAILABLE' WHERE room_id = $1 AND date = $2 AND start_time = '19:00'`,
        [roomId, futureDate],
      );
      cnt = await db.query<{ c: string }>(`SELECT count(*) c FROM slot_available_events`);
      expect(Number(cnt.rows[0].c)).toBe(1);

      // AVAILABLE → AVAILABLE 재설정은 새 이벤트를 만들지 않는다
      await db.query(
        `UPDATE slots SET status = 'AVAILABLE' WHERE room_id = $1 AND date = $2 AND start_time = '19:00'`,
        [roomId, futureDate],
      );
      cnt = await db.query<{ c: string }>(`SELECT count(*) c FROM slot_available_events`);
      expect(Number(cnt.rows[0].c)).toBe(1);
    });

    it('AVAILABLE 신규 INSERT 는 이벤트를 만든다', async () => {
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      const cnt = await db.query<{ c: string }>(`SELECT count(*) c FROM slot_available_events`);
      expect(Number(cnt.rows[0].c)).toBe(1);
    });
  });

  describe('dispatch 매칭·멱등성', () => {
    it('구독과 매칭해 발송(dry-run)하고 딜리버리를 기록하며, 재실행은 중복 발송하지 않는다', async () => {
      const deviceId = await createDevice('tok-1');
      await createSubscription({ deviceId, studioIds: [studioId], dates: [futureDate] });
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');

      const s1 = await dispatcher.dispatch();
      expect(s1.dryRun).toBe(true); // FCM 미설정
      expect(s1.claimedEvents).toBe(1);
      expect(s1.candidates).toBe(1);
      expect(s1.sent).toBe(1);
      expect(s1.failed).toBe(0);

      const del = await db.query<{ status: string }>(`SELECT status FROM notification_deliveries`);
      expect(del.rows).toHaveLength(1);
      expect(del.rows[0].status).toBe('SENT');

      // 재실행: 처리할 이벤트가 없다.
      const s2 = await dispatcher.dispatch();
      expect(s2.claimedEvents).toBe(0);
      expect(s2.sent).toBe(0);

      // 같은 슬롯에 대한 이벤트가 다시 생겨도(예: 재스크랩) 딜리버리 dedup 으로 재발송하지 않는다.
      await db.query(
        `INSERT INTO slot_available_events (room_id, slot_date, slot_start_time)
         VALUES ($1, $2, '19:00')`,
        [roomId, futureDate],
      );
      const s3 = await dispatcher.dispatch();
      expect(s3.claimedEvents).toBe(1);
      expect(s3.candidates).toBe(0); // 이미 보낸 슬롯이라 후보에서 제외
      const delCnt = await db.query<{ c: string }>(`SELECT count(*) c FROM notification_deliveries`);
      expect(Number(delCnt.rows[0].c)).toBe(1);
    });

    it('같은 디바이스에 같은 슬롯을 가리키는 구독이 여러 개 있어도 푸시는 1건만 보낸다', async () => {
      const deviceId = await createDevice('tok-dup-device');
      const firstSubId = await createSubscription({ deviceId, studioIds: [studioId], dates: [futureDate] });
      const secondSubId = await createSubscription({ deviceId, studioIds: [studioId], dates: [futureDate] });
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');

      const s1 = await dispatcher.dispatch();
      expect(s1.claimedEvents).toBe(1);
      expect(s1.candidates).toBe(1);
      expect(s1.sent).toBe(1);
      expect(s1.failed).toBe(0);

      const deliveries = await db.query<{ subscription_id: string; status: string; error: string | null }>(
        `SELECT subscription_id, status, error
         FROM notification_deliveries
         ORDER BY subscription_id`,
      );
      expect(deliveries.rows).toEqual([
        { subscription_id: String(firstSubId), status: 'SENT', error: null },
        {
          subscription_id: String(secondSubId),
          status: 'SKIPPED',
          error: 'bundled into device notification',
        },
      ]);

      await db.query(
        `INSERT INTO slot_available_events (room_id, slot_date, slot_start_time)
         VALUES ($1, $2, '19:00')`,
        [roomId, futureDate],
      );
      const s2 = await dispatcher.dispatch();
      expect(s2.claimedEvents).toBe(1);
      expect(s2.candidates).toBe(0);
      const delCnt = await db.query<{ c: string }>(`SELECT count(*) c FROM notification_deliveries`);
      expect(Number(delCnt.rows[0].c)).toBe(2);
    });

    it('이벤트가 없으면 빈 요약을 돌려준다', async () => {
      const s = await dispatcher.dispatch();
      expect(s).toMatchObject({ claimedEvents: 0, candidates: 0, sent: 0, failed: 0 });
    });
  });

  describe('매칭 필터', () => {
    it('time_windows 밖의 시간은 제외, 안의 시간은 포함', async () => {
      const deviceId = await createDevice('tok-tw');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        timeWindows: [{ from: '18:00', to: '20:00' }],
      });
      await insertAvailableSlot(roomId, futureDate, '21:00', '22:00'); // 윈도우 밖
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00'); // 윈도우 안

      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(1);
      const d = await db.query<{ slot_start_time: string }>(
        `SELECT slot_start_time::text FROM notification_deliveries`,
      );
      expect(d.rows[0].slot_start_time).toBe('19:00:00');
    });

    it('구간이 윈도우보다 일찍 시작해도 윈도우 안 연속 가용이면 매칭된다', async () => {
      const deviceId = await createDevice('tok-tw-early');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        timeWindows: [{ from: '19:00', to: '22:00' }],
        minDuration: 2,
      });
      // 18:00 이 먼저 비어 있던 상태(이벤트 소비됨).
      await insertAvailableSlot(roomId, futureDate, '18:00', '19:00');
      const s1 = await dispatcher.dispatch();
      expect(s1.candidates).toBe(0);

      // 19:00·20:00 이 새로 열려 18:00~21:00 구간 완성. 구간 시작(18:00)은 윈도우 밖이지만
      // 윈도우 안(19:00~21:00)에 2시간 연속 가용이 생겼으므로 알림이 가야 한다.
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      await insertAvailableSlot(roomId, futureDate, '20:00', '21:00');
      const s2 = await dispatcher.dispatch();
      expect(s2.candidates).toBe(1);
      const d = await db.query<{ slot_start_time: string }>(
        `SELECT slot_start_time::text FROM notification_deliveries WHERE status = 'SENT'`,
      );
      // 딜리버리·알림 앵커는 구간 시작(18:00).
      expect(d.rows.map((r) => r.slot_start_time)).toEqual(['18:00:00']);
    });

    it('윈도우 안 시작으로는 min_duration 이 구간 끝을 넘으면 매칭되지 않는다', async () => {
      const deviceId = await createDevice('tok-tw-short');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        timeWindows: [{ from: '20:00', to: '22:00' }],
        minDuration: 2,
      });
      // 19:00~21:00 구간(2시간)이지만 윈도우 안 시작점은 20:00 → 20:00+2h 는 구간 끝(21:00)을 넘는다.
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      await insertAvailableSlot(roomId, futureDate, '20:00', '21:00');
      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(0);
    });

    it('24:00 상한 윈도우는 자정까지의 연속 가용을 인정한다', async () => {
      const deviceId = await createDevice('tok-tw-midnight');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        timeWindows: [{ from: '22:00', to: '24:00' }],
        minDuration: 2,
      });
      await insertAvailableSlot(roomId, futureDate, '22:00', '23:00');
      await insertAvailableSlot(roomId, futureDate, '23:00', '24:00');
      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(1);
    });

    it('min_capacity 가 방 capacity_max 보다 크면 제외', async () => {
      const deviceId = await createDevice('tok-cap');
      // roomId capacity_max=4, 6 이상 요구 → 제외
      await createSubscription({ deviceId, studioIds: [studioId], dates: [futureDate], minCapacity: 6 });
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');

      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(0);
    });

    it('min_duration 미충족(단일 시간)이면 매칭되지 않는다', async () => {
      const deviceId = await createDevice('tok-dur');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        minDuration: 2,
      });
      // 19:00 만 가용 → 2시간 연속 미충족
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      const s1 = await dispatcher.dispatch();
      expect(s1.candidates).toBe(0);
    });

    it('연속 2시간이 함께 열리면 블록당 1건만, 시작 시각을 앵커로 매칭된다', async () => {
      const deviceId = await createDevice('tok-dur2');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        minDuration: 2,
      });
      // 19:00, 20:00 함께 가용 → 19:00 시작 2시간 블록. 두 슬롯 이벤트가 같은 구간으로 모여
      // 후보는 1건(중복 방지), 알림은 구간 시작(19:00) 기준.
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      await insertAvailableSlot(roomId, futureDate, '20:00', '21:00');
      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(1);
      const d = await db.query<{ slot_start_time: string }>(
        `SELECT slot_start_time::text FROM notification_deliveries`,
      );
      expect(d.rows.map((r) => r.slot_start_time)).toEqual(['19:00:00']);
    });

    it('연속 슬롯이 나중에 열려 블록이 완성돼도 놓치지 않는다(순서 무관)', async () => {
      const deviceId = await createDevice('tok-order');
      await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [futureDate],
        minDuration: 2,
      });
      // 19:00 만 먼저 열림 → 단독이라 미매칭, 이벤트는 소비된다.
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');
      const s1 = await dispatcher.dispatch();
      expect(s1.candidates).toBe(0);

      // 20:00 이 나중에 열려 19:00~21:00 2시간 블록 완성 → 시작(19:00) 기준으로 매칭된다.
      await insertAvailableSlot(roomId, futureDate, '20:00', '21:00');
      const s2 = await dispatcher.dispatch();
      expect(s2.candidates).toBe(1);
      const d = await db.query<{ slot_start_time: string }>(
        `SELECT slot_start_time::text FROM notification_deliveries`,
      );
      expect(d.rows.map((r) => r.slot_start_time)).toEqual(['19:00:00']);
    });

    it('모든 날짜가 지난 구독은 dispatch 때 비활성화된다', async () => {
      const deviceId = await createDevice('tok-expired');
      const pd = await db.query<{ d: string }>(
        `SELECT ((NOW() AT TIME ZONE 'Asia/Seoul')::date - 1)::text AS d`,
      );
      const pastDate = pd.rows[0].d;
      const expiredId = await createSubscription({ deviceId, studioIds: [studioId], dates: [pastDate] });
      // 미래 날짜가 하나라도 남아 있으면 유지된다.
      const activeId = await createSubscription({
        deviceId,
        studioIds: [studioId],
        dates: [pastDate, futureDate],
      });

      const s = await dispatcher.dispatch();
      expect(s.expiredSubscriptions).toBe(1);

      const rows = await db.query<{ id: string; is_active: boolean }>(
        `SELECT id, is_active FROM notification_subscriptions ORDER BY id`,
      );
      expect(rows.rows.find((r) => Number(r.id) === expiredId)?.is_active).toBe(false);
      expect(rows.rows.find((r) => Number(r.id) === activeId)?.is_active).toBe(true);
    });

    it('이벤트가 배치 크기를 넘어도 한 실행에서 모두 소진한다', async () => {
      const prev = process.env.NOTIFY_EVENT_BATCH;
      process.env.NOTIFY_EVENT_BATCH = '2';
      try {
        const deviceId = await createDevice('tok-burst');
        await createSubscription({ deviceId, studioIds: [studioId], dates: [futureDate] });
        for (let h = 10; h < 15; h++) {
          await insertAvailableSlot(roomId, futureDate, `${h}:00`, `${h + 1}:00`);
        }

        const s = await dispatcher.dispatch();
        expect(s.claimedEvents).toBe(5); // 배치 2건씩 3라운드에 걸쳐 전부 소비
        expect(s.candidates).toBe(1); // 같은 연속 블록이라 알림은 1건

        const remaining = await db.query<{ c: string }>(
          `SELECT count(*) c FROM slot_available_events WHERE processed_at IS NULL`,
        );
        expect(Number(remaining.rows[0].c)).toBe(0);
      } finally {
        if (prev === undefined) delete process.env.NOTIFY_EVENT_BATCH;
        else process.env.NOTIFY_EVENT_BATCH = prev;
      }
    });

    it('다른 스튜디오만 구독하면 매칭되지 않는다', async () => {
      const deviceId = await createDevice('tok-scope');
      await createSubscription({ deviceId, studioIds: [otherStudioId], dates: [futureDate] });
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');

      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(0);
    });

    it('area 구독은 해당 지역 스튜디오의 슬롯과 매칭된다', async () => {
      const deviceId = await createDevice('tok-area');
      await createSubscription({ deviceId, areaIds: [areaId], dates: [futureDate] });
      await insertAvailableSlot(roomId, futureDate, '19:00', '20:00');

      const s = await dispatcher.dispatch();
      expect(s.candidates).toBe(1);
    });
  });
});

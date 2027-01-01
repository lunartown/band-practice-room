-- 2027-01-02 엠플사운드 방 추가와 중복 합주실 비노출.

-- 1) 엠플사운드: 스페이스클라우드(space/79922)에 있으나 카탈로그에 없던 밴드 합주실 5개.
--    D room 은 최대 3인실이라 넣지 않는다. 요금·인원은 스페이스클라우드 상품 기준.
WITH new_room(name, price, capacity, external_key) AS (
  VALUES
    ('E룸', 20000, 5, '134042:234111'),
    ('S1룸', 30000, 10, '134036:234099'),
    ('S2룸', 28000, 10, '134037:234101'),
    ('T1룸', 28000, 10, '134038:234103'),
    ('T2룸', 28000, 10, '134039:234105')
), upserted AS (
  INSERT INTO rooms (studio_id, name, price_per_hour, price_source, capacity_min, capacity_max, is_active)
  SELECT s.id, n.name, n.price, 'SCRAPED', n.capacity, n.capacity, true
  FROM new_room n
  JOIN studios s ON s.slug = 'studio-강남-엠플사운드'
  ON CONFLICT (studio_id, name) DO UPDATE SET
    price_per_hour = EXCLUDED.price_per_hour,
    price_source = EXCLUDED.price_source,
    capacity_min = EXCLUDED.capacity_min,
    capacity_max = EXCLUDED.capacity_max
  RETURNING id, name
), typed AS (
  INSERT INTO room_type_assignments (room_id, room_type_id, is_primary, source, note)
  SELECT u.id, rt.id, true, 'MANUAL', '스페이스클라우드 공간 소개: 밴드연습을 할 수 있는 합주실, 앰프 보유'
  FROM upserted u
  JOIN room_types rt ON rt.slug = 'band'
  ON CONFLICT (room_id, room_type_id) DO UPDATE SET
    is_primary = EXCLUDED.is_primary, source = EXCLUDED.source, note = EXCLUDED.note, updated_at = now()
)
INSERT INTO room_sources (room_id, source_id, external_key, url)
SELECT u.id, src.id, n.external_key, 'https://www.spacecloud.kr/space/79922'
FROM upserted u
JOIN new_room n ON n.name = u.name
JOIN sources src ON src.code = 'spacecloud'
ON CONFLICT (room_id, source_id) DO UPDATE SET
  external_key = EXCLUDED.external_key, url = EXCLUDED.url;

-- 2) 같은 장소가 두 번 노출되던 곳. 예약 시간이 수집되지 않는 쪽을 숨긴다.
UPDATE studios
SET is_active = false
WHERE is_active = true
  AND slug IN (
    'studio-기타-서울-그루브합주실',      -- 그루브뮤직스튜디오(네이버 예약 697587) B홀과 같은 방
    'studio-혜화/성신여대-애플합주실'     -- 드림 대학로 1호점(창경궁로 231)과 같은 장소
  );

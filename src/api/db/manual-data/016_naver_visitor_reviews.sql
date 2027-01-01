-- 2027-01-02 네이버 검색 결과에서 확인한 방문자 리뷰 수. 네이버 예약 연결이 없어 enrich 가 채우지 못하는 곳만 넣는다.
-- 자동으로 갱신되지 않는다. 이미 값이 있으면 건드리지 않는다.
UPDATE studios s
SET review_count = v.review_count
FROM (
  VALUES
    ('studio-합정/홍대-별나무', 42),
    ('studio-사당/이수-그루브-사당점', 7),
    ('studio-사당/이수-드림-사당1호점', 1),
    ('studio-사당/이수-드림-사당2호점', 1),
    ('studio-방배-그루브-방배점', 5),
    ('studio-혜화/성신여대-드림-대학로점', 87),
    ('studio-강남-엠플사운드', 13),
    ('studio-사당/이수-이엠합주실', 1),
    ('studio-신도림/영등포구청-팽이합주실', 2),
    ('studio-기타-서울-레몬합주실-레몬드럼연습실', 1)
) AS v(slug, review_count)
WHERE s.slug = v.slug
  AND s.review_count IS NULL;

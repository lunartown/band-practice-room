-- 밴드 합주실도 운영하지만 음악연습실 성격이 강한 업체를 기본 정렬에서 뒤로 보낸다.
UPDATE studios
SET is_practice_studio = true
WHERE is_practice_studio = false
  AND slug IN (
    'studio-naver-1715608580', -- KCO실용음악연습실
    'studio-naver-1710978660', -- 그레이스 음악연습실 남산점
    'studio-naver-2056223523', -- 제이투실용음악학원
    'studio-naver-1564915611', -- 가스펠뮤직스튜디오 음악연습실
    'studio-신도림/영등포구청-음악연습실순스튜디오', -- [음악연습실]순스튜디오
    'studio-naver-1205198414', -- 당나귀음악연습실
    'studio-naver-1510661945', -- 마이부스 연습실 연신내점
    'studio-naver-1187934379', -- 위드어스 음악연습실
    'studio-naver-1308369398', -- 뮤잼 악기연습실
    'studio-naver-2077712012', -- 소리온 음악연습실
    'studio-naver-1905868181'  -- 조져비트 드럼 스튜디오 연신내점
  );

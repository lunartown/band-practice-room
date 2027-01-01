// 사용자에게는 밴드 합주실로 분류된 방만 노출한다. 겸용 방은 대표 종류가 아니어도 포함하고,
// 종류가 없는(미확인) 방은 제외한다. roomAlias 는 SQL 에 그대로 들어가므로 코드 상수만 넘긴다.
export function isBandRoomSql(roomAlias: string) {
  return `EXISTS (
    SELECT 1
    FROM room_type_assignments rta
    JOIN room_types rt ON rt.id = rta.room_type_id
    WHERE rta.room_id = ${roomAlias}.id AND rt.slug = 'band'
  )`;
}

/* 대한민국 양력 공휴일 (월별 표시용) */
const SOLAR = {
  1: [{ day: 1, name: '신정' }],
  3: [{ day: 1, name: '삼일절' }],
  5: [{ day: 5, name: '어린이날' }],
  6: [{ day: 6, name: '현충일' }],
  8: [{ day: 15, name: '광복절' }],
  10: [{ day: 3, name: '개천절' }, { day: 9, name: '한글날' }],
  12: [{ day: 25, name: '성탄절' }],
};

/** 해당 월의 공휴일 목록 [{day, name}] — 음력 명절(설·추석)은 해마다 달라 제외 */
export function holidaysFor(year, month) {
  void year;
  return (SOLAR[month] || []).slice().sort((a, b) => a.day - b.day);
}

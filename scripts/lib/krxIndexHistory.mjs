// 코스피/코스닥 지수의 종가·거래대금·시가총액 히스토리 캐시.
// data.go.kr의 GetMarketIndexInfoService(기간조회 가능)가 2026-12-11 무렵부터
// "서비스가 존재하지 않거나 폐기됨"을 내서 KRX Open API(idx/kospi_dd_trd,
// idx/kosdaq_dd_trd)로 이전 — 다만 이 KRX API는 날짜 하나당 전체 지수 스냅샷만
// 주고 기간조회를 지원하지 않으므로, 하루치 호출로 그날 값만 받아 로컬 캐시 파일에
// 누적하는 방식(realestate-report와 동일한 패턴). 매일 "오늘" 하루만 추가 호출하면
// 되므로 비용이 적게 든다.

import { fetchJson, addDays, toYyyymmdd } from "./dateKst.mjs";

const KRX_BASE = "https://data-dbg.krx.co.kr/svc/apis/idx";
const KRX_OP_BY_MARKET = { 코스피: "kospi_dd_trd", 코스닥: "kosdaq_dd_trd" };
const RETAIN_DAYS = 150; // 3개월 평균 계산에 여유 있게 보관

/** market("코스피"|"코스닥")의 dateStr(YYYYMMDD) 스냅샷에서 해당 지수(정확히 그 이름) 한 줄을 가져옴 */
export async function fetchIndexSnapshot(krxApiKey, market, dateStr) {
  const op = KRX_OP_BY_MARKET[market];
  const url = `${KRX_BASE}/${op}?AUTH_KEY=${krxApiKey}&basDd=${dateStr}`;
  const data = await fetchJson(url, `지수히스토리 ${market} ${dateStr}`);
  if (data?.respCode) throw new Error(`[지수히스토리 ${market}] ${data.respCode} ${data.respMsg}`);
  const row = (data.OutBlock_1 || []).find((r) => r.IDX_NM === market);
  if (!row) return null;
  const close = Number(row.CLSPRC_IDX);
  if (!Number.isFinite(close) || close <= 0) return null; // 휴장/무거래일은 필드가 빈 문자열로 내려옴
  return { close, trdval: Number(row.ACC_TRDVAL), mktcap: Number(row.MKTCAP) };
}

function pruneOld(historyByMarket, oldestDateStr) {
  for (const date of Object.keys(historyByMarket)) {
    if (date < oldestDateStr) delete historyByMarket[date];
  }
}

/**
 * 캐시 파일을 읽어 today(KST Date)까지 빠진 날짜(최근 며칠 치, 보통 1~2일)를 채우고
 * 오래된 항목은 정리한 뒤 메모리의 history 객체를 반환. 파일 쓰기는 호출부에서
 * (변경 있을 때만) writeFileSync로 수행 — 이 함수는 git 접근을 모름.
 */
export async function updateIndexHistory({ historyPath, krxApiKey, today, lookbackDaysIfEmpty = 0 }) {
  const fs = await import("node:fs");
  let history;
  try {
    history = JSON.parse(fs.readFileSync(historyPath, "utf-8"));
  } catch {
    history = { 코스피: {}, 코스닥: {} };
  }

  const todayStr = toYyyymmdd(today);
  const oldestNeeded = toYyyymmdd(addDays(today, -RETAIN_DAYS));

  for (const market of ["코스피", "코스닥"]) {
    const existingDates = Object.keys(history[market] || {});
    const hasAny = existingDates.length > 0;
    // 캐시가 비어있으면(최초 1회) lookbackDaysIfEmpty만큼, 아니면 최근 5일만 보강 시도
    // (휴장일 등으로 빠진 날짜가 있어도 조용히 건너뜀 — fetchIndexSnapshot이 null 반환)
    const lookback = hasAny ? 5 : lookbackDaysIfEmpty;
    for (let i = lookback; i >= 0; i--) {
      const d = addDays(today, -i);
      const dStr = toYyyymmdd(d);
      if (dStr > todayStr) continue;
      if (history[market][dStr]) continue; // 이미 있음
      try {
        const snap = await fetchIndexSnapshot(krxApiKey, market, dStr);
        if (snap) history[market][dStr] = snap;
      } catch (err) {
        console.error(`지수히스토리 ${market} ${dStr} 조회 실패: ${err.message}`);
      }
    }
    pruneOld(history[market], oldestNeeded);
  }

  return history;
}

/** history[market] 객체를 오름차순(과거->최신) [{date, close, trdval, mktcap}] 배열로 */
export function seriesFor(history, market) {
  return Object.entries(history[market] || {})
    .map(([date, v]) => ({ date, ...v }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

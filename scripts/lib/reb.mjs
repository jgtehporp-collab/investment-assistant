// 한국부동산원 R-ONE Open API (주간 통계) 유틸.
import { fetchJson } from "./dateKst.mjs";

const BASE = "https://www.reb.or.kr/r-one/openapi/SttsApiTblData.do";

export const REB_STATBL = {
  매매가격지수: "T244183132827305",
  전세가격지수: "T247713133046872",
  매매수급동향: "T248163133074619",
  전세수급동향: "T245423133086632",
};

export const REB_REGION_CLS = {
  수도권: 50002,
  지방권: 50003,
};

// 해외 클라우드에서 www.reb.or.kr TLS 연결이 끊기는 경우(2026-12-28~)가 있어, 설정돼 있으면
// 부동산 분석 앱(Vercel 서울 리전)의 통계 프록시를 먼저 거치고, 실패하면 R-ONE에 직접 접속.
// REB_PROXY_URL = 앱 주소(예: https://xxx.vercel.app), REB_PROXY_SECRET = 그 앱의 HOT_BUILD_SECRET 값
// (부동산 앱 GitHub Actions와 같은 이름인 HOT_SOURCE_URL / HOT_BUILD_SECRET도 인식)
const PROXY_URL = (process.env.REB_PROXY_URL || process.env.HOT_SOURCE_URL || "").trim().replace(/\/+$/, "");
const PROXY_SECRET = (process.env.REB_PROXY_SECRET || process.env.HOT_BUILD_SECRET || "").trim();

async function fetchViaProxy(statblId, clsId, label) {
  const url = `${PROXY_URL}/api/internal/stats?src=reb-series&statbl=${encodeURIComponent(statblId)}&cls=${encodeURIComponent(clsId)}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${PROXY_SECRET}` }, signal: AbortSignal.timeout(60_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`[${label}] 서울 경유 HTTP ${res.status}: ${body.error ?? ""}`);
  if (!Array.isArray(body.rows) || !body.rows.length) throw new Error(`[${label}] 서울 경유 응답에 데이터 없음`);
  return body.rows.map((r) => ({ date: r.date, value: Number(r.value) })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** 특정 통계표(STATBL_ID)의 특정 지역(CLS_ID) 주간 시계열 전체를 [{date, value}] (날짜 오름차순)로 가져옴 */
export async function fetchRebWeeklySeries(statblId, clsId, key, label) {
  if (PROXY_URL && PROXY_SECRET) {
    // 프록시 쪽 순간 장애 대비 1회 재시도, 그래도 안 되면 직접 접속으로
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await fetchViaProxy(statblId, clsId, label);
      } catch (err) {
        console.warn(`${err.message}${attempt === 1 && !/HTTP 4\d\d/.test(err.message) ? " - 재시도" : " - R-ONE 직접 접속으로 전환"}`);
        if (/HTTP 4\d\d/.test(err.message)) break; // 인증·요청 오류는 재시도해도 같음
        if (attempt === 1) await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  const url = `${BASE}?STATBL_ID=${statblId}&DTACYCLE_CD=WK&CLS_ID=${clsId}&KEY=${key}&Type=json&pIndex=1&pSize=1000`;
  const data = await fetchJson(url, label);
  if (!data.SttsApiTblData) {
    throw new Error(`[${label}] R-ONE 응답 이상: ${JSON.stringify(data).slice(0, 200)}`);
  }
  const rows = data.SttsApiTblData[1].row;
  return rows.map((r) => ({ date: r.WRTTIME_DESC, value: Number(r.DTA_VAL) })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

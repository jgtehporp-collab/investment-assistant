#!/usr/bin/env node
// 매일 개장전 리포트: 예탁금/신용잔고/코스피·코스닥 거래대금/미 10년물 국채금리/원달러/삼전닉스비중
// 계산 후 텔레그램으로 직접 전송까지 수행 (MCP 커넥터 불필요).
// 필요 환경변수: DATA_GO_KR_KEY (URL-encoded), FRED_API_KEY, KRX_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowKst, toYyyymmdd, addMonths, isWeekend, isHoliday, isFirstBusinessDayOfWeek, fetchJson, sendTelegramMessage } from "./lib/dateKst.mjs";
import { getRecentTradingDays, buildOversoldList, combineMarketOversoldLists } from "./lib/rsiScreener.mjs";
import { buildUsIpoOverheatSignal, buildKrIpoOverheatSignal } from "./lib/ipoOverheat.mjs";
import { updateIndexHistory, seriesFor } from "./lib/krxIndexHistory.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HISTORY_PATH = join(__dirname, "..", "data", "kospi-kosdaq-index-history.json");

const DATA_GO_KR_KEY = process.env.DATA_GO_KR_KEY;
const FRED_API_KEY = process.env.FRED_API_KEY;
const KRX_API_KEY = process.env.KRX_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

if (!DATA_GO_KR_KEY || !FRED_API_KEY || !KRX_API_KEY || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  console.error("DATA_GO_KR_KEY / FRED_API_KEY / KRX_API_KEY / TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 환경변수가 필요합니다.");
  process.exit(1);
}

/** data.go.kr 일별 통계 오퍼레이션 공통 조회: beginBasDt~endBasDt 구간의 [{date, value}] (날짜 내림차순) */
async function fetchDailySeries({ baseUrl, operation, field, extraParams = "", begin, end, label }) {
  const url =
    `${baseUrl}/${operation}?serviceKey=${DATA_GO_KR_KEY}&numOfRows=200&pageNo=1&resultType=json` +
    `&beginBasDt=${toYyyymmdd(begin)}&endBasDt=${toYyyymmdd(end)}${extraParams}`;
  const data = await fetchJson(url, label);
  const items = data?.response?.body?.items?.item;
  const list = Array.isArray(items) ? items : items ? [items] : [];
  return list
    .map((it) => ({ date: it.basDt, value: Number(it[field]) }))
    .filter((r) => Number.isFinite(r.value))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

async function fetchFredDaily(seriesId, begin, end, label) {
  const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  const url =
    `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${FRED_API_KEY}` +
    `&file_type=json&sort_order=desc&observation_start=${fmt(begin)}&observation_end=${fmt(end)}`;
  const data = await fetchJson(url, label);
  return (data.observations || [])
    .filter((o) => o.value !== ".")
    .map((o) => ({ date: o.date.replaceAll("-", ""), value: Number(o.value) }));
}

/** KRX Open API에서 특정 영업일의 유가증권(코스피) 전종목 시세를 가져옴 */
async function fetchKrxKospiSnapshot(dateStr) {
  const url = `https://data-dbg.krx.co.kr/svc/apis/sto/stk_bydd_trd?AUTH_KEY=${KRX_API_KEY}&basDd=${dateStr}`;
  const data = await fetchJson(url, `삼전닉스비중 KRX ${dateStr}`);
  return data.OutBlock_1 || [];
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** kospiDates(YYYYMMDD 목록)에 대해 삼성전자(005930)+SK하이닉스(000660) 합산 시가총액 시리즈를 구함 */
async function fetchSamsungHynixCombinedCapSeries(kospiDates) {
  const rows = await mapWithConcurrency(kospiDates, 3, async (date) => {
    try {
      const snapshot = await fetchKrxKospiSnapshot(date);
      const samsung = snapshot.find((r) => r.ISU_CD === "005930");
      const hynix = snapshot.find((r) => r.ISU_CD === "000660");
      if (!samsung || !hynix) return null;
      return { date, value: Number(samsung.MKTCAP) + Number(hynix.MKTCAP) };
    } catch {
      return null; // 개별 날짜 실패는 건너뜀 (3개월평균 계산에 큰 영향 없음)
    }
  });
  return rows.filter(Boolean);
}

function threeMonthAvg(series, latestDateStr) {
  const y = Number(latestDateStr.slice(0, 4));
  const m = Number(latestDateStr.slice(4, 6));
  const d = Number(latestDateStr.slice(6, 8));
  const latest = new Date(Date.UTC(y, m - 1, d));
  const cutoff = addMonths(latest, -3);
  const cutoffStr = toYyyymmdd(cutoff);
  const inWindow = series.filter((r) => r.date >= cutoffStr && r.date <= latestDateStr);
  if (inWindow.length === 0) return null;
  return inWindow.reduce((sum, r) => sum + r.value, 0) / inWindow.length;
}

function pctChange(latest, base) {
  if (!base) return null;
  return ((latest - base) / base) * 100;
}

function fmtPct(v, digits = 1) {
  if (v === null || Number.isNaN(v)) return "N/A";
  const sign = v >= 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}%`;
}

function fmtPctP(v, digits = 2) {
  if (v === null || Number.isNaN(v)) return "N/A";
  const sign = v >= 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}%p`;
}

function fmtJo(v, digits = 1) {
  return `${(v / 1e12).toFixed(digits)}조`;
}

/** 폴리마켓에서 현재 진행 중인(가장 가까운 미래 FOMC) "Fed Decision" 마켓을 찾아 인상/동결/인하 3분류 확률(%)과 D-day를 구함 */
async function fetchFedRateOutlook(today) {
  const url = "https://gamma-api.polymarket.com/public-search?q=fed%20decision&limit_per_type=20";
  const data = await fetchJson(url, "폴리마켓Fed금리");
  const now = Date.now();
  const candidates = (data.events || [])
    .filter((e) => e.slug?.startsWith("fed-decision-in-") && e.closed === false && Array.isArray(e.markets) && e.markets.length > 0)
    .map((e) => ({ event: e, endMs: Date.parse(e.endDate) }))
    .filter((c) => Number.isFinite(c.endMs) && c.endMs >= now)
    .sort((a, b) => a.endMs - b.endMs);
  if (candidates.length === 0) throw new Error("[폴리마켓Fed금리] 진행 중인 Fed Decision 마켓을 찾지 못함");
  const event = candidates[0].event;

  let hike = 0;
  let hold = 0;
  let cut = 0;
  for (const m of event.markets) {
    const yesPrice = Number(JSON.parse(m.outcomePrices)[0]) * 100;
    const label = m.groupItemTitle || "";
    if (label.includes("decrease")) cut += yesPrice;
    else if (label.includes("increase")) hike += yesPrice;
    else if (label.toLowerCase().includes("no change")) hold += yesPrice;
  }

  const meetingDate = new Date(candidates[0].endMs);
  const monthLabel = `${meetingDate.getUTCMonth() + 1}월`;
  const todayMidnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const meetingMidnight = Date.UTC(meetingDate.getUTCFullYear(), meetingDate.getUTCMonth(), meetingDate.getUTCDate());
  const dday = Math.round((meetingMidnight - todayMidnight) / 86400000);
  const ddayLabel = dday === 0 ? "D-DAY" : dday > 0 ? `D-${dday}` : `D+${-dday}`;

  return { monthLabel, ddayLabel, hike, hold, cut };
}

/** series가 오름차순(과거->최신) [{date, value}]일 때 buildMetric과 동일한 모양으로 변환 */
function metricFromSeries(series) {
  if (series.length === 0) return null;
  const latest = series[series.length - 1];
  const prev = series[series.length - 2] ?? null;
  const avg3m = threeMonthAvg(series, latest.date);
  return {
    date: latest.date,
    value: latest.value,
    dayChangePct: prev ? pctChange(latest.value, prev.value) : null,
    avg3mChangePct: avg3m ? pctChange(latest.value, avg3m) : null,
    series,
  };
}

async function buildMetric({ baseUrl, operation, field, extraParams, begin, end, label }) {
  const series = await fetchDailySeries({ baseUrl, operation, field, extraParams, begin, end, label });
  if (series.length === 0) throw new Error(`[${label}] 데이터 없음: ${operation}${extraParams}`);
  const latest = series[0];
  const prev = series[1] ?? null;
  const avg3m = threeMonthAvg(series, latest.date);
  return {
    date: latest.date,
    value: latest.value,
    dayChangePct: prev ? pctChange(latest.value, prev.value) : null,
    avg3mChangePct: avg3m ? pctChange(latest.value, avg3m) : null,
    series,
  };
}

/** 이미 %인 두 값의 차이(퍼센트포인트). base가 없으면 null. */
function diffPp(latest, base) {
  if (base === null || base === undefined) return null;
  return latest - base;
}

/** 두 금액 시리즈(날짜 일치)로 비율(%) 시리즈를 만들고, 그 비율의 전일비/3개월평균비를 %p로 계산 */
function buildRatioMetric(numeratorSeries, denominatorSeries) {
  const denomByDate = new Map(denominatorSeries.map((r) => [r.date, r.value]));
  const ratioSeries = numeratorSeries
    .filter((r) => denomByDate.has(r.date) && denomByDate.get(r.date))
    .map((r) => ({ date: r.date, value: (r.value / denomByDate.get(r.date)) * 100 }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  if (ratioSeries.length === 0) throw new Error("예탁금 대비 신용잔고 비율 데이터 없음");
  const latest = ratioSeries[0];
  const prev = ratioSeries[1] ?? null;
  const avg3m = threeMonthAvg(ratioSeries, latest.date);
  return {
    value: latest.value,
    dayChangePp: prev ? diffPp(latest.value, prev.value) : null,
    avg3mChangePp: avg3m ? diffPp(latest.value, avg3m) : null,
  };
}

async function main() {
  const today = nowKst();
  if (isWeekend(today)) {
    console.log("SKIP: weekend");
    return;
  }
  if (await isHoliday(DATA_GO_KR_KEY, today)) {
    console.log("SKIP: holiday");
    return;
  }

  const begin = addMonths(today, -4);
  const KOFIA_BASE = "https://apis.data.go.kr/1160100/service/GetKofiaStatisticsInfoService";

  const dataGoKrJobs = [
    () => buildMetric({ baseUrl: KOFIA_BASE, operation: "getSecuritiesMarketTotalCapitalInfo", field: "invrDpsgAmt", begin, end: today, label: "예탁금" }),
    () => buildMetric({ baseUrl: KOFIA_BASE, operation: "getGrantingOfCreditBalanceInfo", field: "crdTrFingWhl", begin, end: today, label: "신용잔고" }),
  ];
  // data.go.kr가 동시 요청에 취약해 보여(임의의 호출이 간헐적으로 실패) 동시성을 2로 제한
  const [deposit, credit] = await mapWithConcurrency(dataGoKrJobs, 2, async (job) => {
    try {
      return await job();
    } catch (err) {
      console.error(`개장전 리포트 지표 조회 실패(건너뜀): ${err.message}`);
      return null;
    }
  });

  // 코스피/코스닥 거래대금·시가총액: data.go.kr의 GetMarketIndexInfoService(기간조회)가
  // 2026-12-11 무렵부터 "서비스가 존재하지 않거나 폐기됨"을 내서 KRX Open API
  // (idx/kospi_dd_trd·kosdaq_dd_trd, 날짜별 스냅샷만 제공)로 이전. 로컬 캐시 파일에
  // 누적해두고 매일 오늘자 1건만 추가 조회.
  let kospi = null;
  let kosdaq = null;
  let kospiMktCap = null;
  try {
    const indexHistory = await updateIndexHistory({ historyPath: INDEX_HISTORY_PATH, krxApiKey: KRX_API_KEY, today });
    writeFileSync(INDEX_HISTORY_PATH, JSON.stringify(indexHistory, null, 2));
    const kospiSeries = seriesFor(indexHistory, "코스피").map((r) => ({ date: r.date, value: r.trdval }));
    const kosdaqSeries = seriesFor(indexHistory, "코스닥").map((r) => ({ date: r.date, value: r.trdval }));
    const kospiMktCapSeries = seriesFor(indexHistory, "코스피").map((r) => ({ date: r.date, value: r.mktcap }));
    kospi = metricFromSeries(kospiSeries);
    kosdaq = metricFromSeries(kosdaqSeries);
    kospiMktCap = metricFromSeries(kospiMktCapSeries);
  } catch (err) {
    console.error(`코스피/코스닥 지수 히스토리 조회 실패(건너뜀): ${err.message}`);
  }

  // 폴리마켓 조회는 KRX 대량 호출(아래) 전에 먼저 끝내둔다.
  // KRX 쪽에서 ~90회 가까운 연쇄 호출이 이어지는데, 그 뒤에 전혀 다른 호스트로
  // 요청을 보내면 연결 풀이 소진돼있어 간헐적으로 실패하는 경우가 있었음.
  let fedLine;
  try {
    const fed = await fetchFedRateOutlook(today);
    fedLine = `${fed.monthLabel} FOMC(${fed.ddayLabel}) 예측(폴리마켓): 인상 ${fed.hike.toFixed(1)}% / 동결 ${fed.hold.toFixed(1)}% / 인하 ${fed.cut.toFixed(1)}%`;
  } catch (err) {
    console.error(`FOMC 예측 조회 실패: ${err.message}`);
    fedLine = "FOMC 예측(폴리마켓): 조회 실패";
  }

  let samjeonNixRatio = null;
  if (kospiMktCap) {
    const samsungHynixSeries = await fetchSamsungHynixCombinedCapSeries(kospiMktCap.series.map((r) => r.date));
    samjeonNixRatio = buildRatioMetric(samsungHynixSeries, kospiMktCap.series);
  }

  const fredSeries = await fetchFredDaily("DGS10", addMonths(today, -1), today, "미국채10년");
  if (fredSeries.length === 0) throw new Error("[미국채10년] FRED 데이터 없음");
  const us10y = fredSeries[0];
  const us10yPrev = fredSeries[1] ?? null;
  const us10yDayChangePp = us10yPrev ? us10y.value - us10yPrev.value : null;

  const krwUsdSeries = await fetchFredDaily("DEXKOUS", addMonths(today, -1), today, "원달러");
  if (krwUsdSeries.length === 0) throw new Error("[원달러] FRED 데이터 없음");
  const krwUsd = krwUsdSeries[0];
  const krwUsdPrev = krwUsdSeries[1] ?? null;
  const krwUsdDayChangePct = krwUsdPrev ? pctChange(krwUsd.value, krwUsdPrev.value) : null;

  const ratio = deposit && credit ? buildRatioMetric(credit.series, deposit.series) : null;

  const dateLabel = `${today.getUTCFullYear()}.${String(today.getUTCMonth() + 1).padStart(2, "0")}.${String(today.getUTCDate()).padStart(2, "0")}`;

  const depositLine = deposit
    ? `주식예탁금잔액 ${fmtJo(deposit.value)}(전일비 ${fmtPct(deposit.dayChangePct)}, 3개월평균비 ${fmtPct(deposit.avg3mChangePct)})`
    : "주식예탁금잔액 조회 실패";
  const creditLine =
    credit && ratio
      ? `신용잔고잔액 ${fmtJo(credit.value)}(예탁금잔액대비 ${ratio.value.toFixed(1)}%[전일비 ${fmtPctP(ratio.dayChangePp)}, 3개월평균비 ${fmtPctP(ratio.avg3mChangePp)}], 전일비 ${fmtPct(credit.dayChangePct)}, 3개월평균비 ${fmtPct(credit.avg3mChangePct)})`
      : "신용잔고잔액 조회 실패";
  const kospiLine = kospi
    ? `코스피 일평균거래대금 ${fmtJo(kospi.value)}(전일비 ${fmtPct(kospi.dayChangePct)}, 3개월평균비 ${fmtPct(kospi.avg3mChangePct)})`
    : "코스피 일평균거래대금 조회 실패";
  const kosdaqLine = kosdaq
    ? `코스닥 일평균거래대금 ${fmtJo(kosdaq.value)}(전일비 ${fmtPct(kosdaq.dayChangePct)}, 3개월평균비 ${fmtPct(kosdaq.avg3mChangePct)})`
    : "코스닥 일평균거래대금 조회 실패";
  const samjeonNixLine = samjeonNixRatio
    ? `삼전닉스비중 : ${samjeonNixRatio.value.toFixed(1)}%(전일대비 ${fmtPctP(samjeonNixRatio.dayChangePp)}, 3개월평균비 ${fmtPctP(samjeonNixRatio.avg3mChangePp)})`
    : "삼전닉스비중 : 조회 실패(코스피시가총액 조회 실패)";

  const message = `${dateLabel} 개장전 정보 말씀드립니다.

${depositLine}
${creditLine}
${kospiLine}
${kosdaqLine}
미 10년물 국채금리 ${us10y.value.toFixed(2)}%(전일비 ${fmtPctP(us10yDayChangePp)})
원/달러 ${krwUsd.value.toFixed(1)}원(전일비 ${fmtPct(krwUsdDayChangePct)})
${samjeonNixLine}${fedLine ? `\n${fedLine}` : ""}`;

  console.log(message);
  await sendTelegramMessage(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, message);
  console.log("SENT: telegram");

  // 주1회(첫영업일) 과매도(RSI14<=30) 스크리너 + IPO 시장 과열 신호 — 본 리포트와 별개 메시지, 실패해도 본 리포트는 이미 전송됨
  if (await isFirstBusinessDayOfWeek(DATA_GO_KR_KEY, today)) {
    await sendOversoldScreener(today, dateLabel);
    await sendIpoOverheatSignal(today, dateLabel);
  }
}

async function sendIpoOverheatSignal(today, dateLabel) {
  let usSection;
  try {
    const us = await buildUsIpoOverheatSignal(today);
    const trendArrow = us.trendPp === null ? "" : us.trendPp > 0 ? "▲개선" : us.trendPp < 0 ? "▼악화" : "-횡보";
    usSection = `[미국] ${us.zone} (상대강도 ${fmtPctP(us.relStrengthPp)}, 1주전비 ${trendArrow} ${us.trendPp !== null ? fmtPctP(us.trendPp) : "N/A"})
  Renaissance IPO ETF 3개월 ${fmtPct(us.ipo3mReturn)} vs S&P500 3개월 ${fmtPct(us.mkt3mReturn)}
  변동성(IPO/시장) ${us.volRatio !== null ? us.volRatio.toFixed(1) + "배" : "N/A"}`;
  } catch (err) {
    console.error(`IPO과열신호 미국 실패: ${err.message}`);
    usSection = "[미국] 조회 실패";
  }

  let krSection;
  try {
    // 메인 리포트에서 이미 당일자까지 갱신해둔 코스피 지수 캐시를 재사용(별도 호출 없음)
    const indexHistory = JSON.parse(readFileSync(INDEX_HISTORY_PATH, "utf-8"));
    const kospiSeries = seriesFor(indexHistory, "코스피");
    const kr = await buildKrIpoOverheatSignal(kospiSeries, KRX_API_KEY, today);
    const trendArrow = kr.trendPp === null ? "" : kr.trendPp > 0 ? "▲개선" : kr.trendPp < 0 ? "▼악화" : "-횡보";
    krSection = `[한국] ${kr.zone} (상대강도 ${fmtPctP(kr.relStrengthPp)}, 1주전비 ${trendArrow} ${kr.trendPp !== null ? fmtPctP(kr.trendPp) : "N/A"})
  현대 UNICORN 포스트IPO액티브 3개월 ${fmtPct(kr.ipo3mReturn)} vs 코스피 3개월 ${fmtPct(kr.mkt3mReturn)}`;
  } catch (err) {
    console.error(`IPO과열신호 한국 실패: ${err.message}`);
    krSection = "[한국] 조회 실패";
  }

  const message = `${dateLabel} IPO 시장 과열 신호 (상대강도 ±5%p 기준: 시장과열/중립/위험회피)

${usSection}

${krSection}`;
  console.log(message);
  try {
    await sendTelegramMessage(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, message);
    console.log("SENT: telegram (IPO 과열신호)");
  } catch (err) {
    console.error(`IPO 과열신호 전송 실패: ${err.message}`);
  }
}

async function sendOversoldScreener(today, dateLabel) {
  const tradingDates = await getRecentTradingDays(DATA_GO_KR_KEY, today, 30);
  const listsByMarket = {};
  const statusByMarket = {}; // "failed" | "empty" | "ok"

  for (const [label, market] of [
    ["코스피", "KOSPI"],
    ["코스닥", "KOSDAQ"],
  ]) {
    try {
      const list = await buildOversoldList({ market, krxApiKey: KRX_API_KEY, tradingDates });
      listsByMarket[label] = list;
      statusByMarket[label] = list.length === 0 ? "empty" : "ok";
    } catch (err) {
      // 코스닥은 KRX 데이터셋 권한이 없을 때가 있어(401) 그 경우 "조회 실패"로 명시
      console.error(`RSI스크리너 ${label} 실패: ${err.message}`);
      statusByMarket[label] = "failed";
    }
  }

  const combined = combineMarketOversoldLists(listsByMarket, { minPerMarket: 3, maxResults: 10 });
  const lines = combined.map(
    (r, i) =>
      `${i + 1}. [${r.market}] ${r.name}(${r.code}) RSI ${r.rsi.toFixed(1)} | 시총 ${fmtJo(r.mktCap)} | 전일 ${fmtPct(r.flucRt)}`
  );

  // 결과에 하나도 안 들어간 시장은 이유(종목 없음/조회 실패)를 명시
  const noteLines = ["코스피", "코스닥"]
    .filter((label) => !combined.some((r) => r.market === label))
    .map((label) => `${label}: ${statusByMarket[label] === "failed" ? "조회 실패" : "조건 충족 종목 없음"}`);

  const bodyLines = lines.length > 0 ? lines : ["조건을 충족하는 종목이 없습니다."];
  const screenerMessage = `${dateLabel} 주간 과매도(RSI14≤30) 스크리너 (시총 1조원 이상 또는 시총순위 300위 이내, 시장별 최소 3종목 보장)

${bodyLines.join("\n")}${noteLines.length > 0 ? `\n\n${noteLines.join("\n")}` : ""}`;
  console.log(screenerMessage);
  try {
    await sendTelegramMessage(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, screenerMessage);
    console.log("SENT: telegram (오버솔드 스크리너)");
  } catch (err) {
    console.error(`오버솔드 스크리너 전송 실패: ${err.message}`);
  }
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});

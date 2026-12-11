import { XMLParser } from "fast-xml-parser";
import fs from "fs";

function loadConfig() {
  try {
    const configData = fs.readFileSync("/app/config.json", "utf8");
    return JSON.parse(configData);
  } catch (error) {
    console.error("[設定エラー] config.json の読み込みに失敗したため、デフォルト値を使用します:", error.message);
    return {
      ignoreKeywords: ["定時", "定常", "解説情報", "長周期地震動", "気象情報", "熱中症警戒アラート", "津波"],
      targetTitles: ["特別警報", "警報", "注意報", "竜巻注意情報"]
    };
  }
}

// 監視する気象庁フィードのリスト
const FEED_URLS = [
  "https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml", // 地震・火山
  "https://www.data.jma.go.jp/developer/xml/feed/extra.xml", // 気象警報・注意報など
];

const BOT_API_URL = "http://discord-bot:3000/api/jma-trigger";
const parser = new XMLParser({ ignoreAttributes: false });
const processedIds = new Set();
const initialFeeds = new Set(FEED_URLS);
const attemptCounts = new Map();
let monitorRunning = false;
const MAX_ATTEMPTS = 10;

// メイン関数：すべてのフィードを巡回
async function monitorJMA() {
  if (monitorRunning) return;
  monitorRunning = true;
  try {
    for (const url of FEED_URLS) {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const xmlText = await response.text();
        const jsonObj = parser.parse(xmlText);

        const rawEntries = jsonObj.feed?.entry;
        const entries = (Array.isArray(rawEntries)
          ? rawEntries
          : [rawEntries]
        ).filter(Boolean);

        const isInitial = initialFeeds.has(url);
        for (const entry of entries) {
          if (!entry.id || processedIds.has(entry.id)) continue;

          if (isInitial) {
            // 起動直後の巡回では過去電文をスキップする。
            // ただし直近10分以内の電文は、再起動中に発生した
            // 災害の可能性があるため通常どおり処理する。
            const updated = Date.parse(entry.updated ?? "");
            const isRecent =
              Number.isFinite(updated) && updated > Date.now() - 10 * 60 * 1000;
            if (!isRecent) {
              processedIds.add(entry.id);
              continue;
            }
          }

          const done = await parseAndSendDetail(entry.id, entry.title);
          if (done) {
            processedIds.add(entry.id);
            attemptCounts.delete(entry.id);
          } else {
            const attempts = (attemptCounts.get(entry.id) ?? 0) + 1;
            if (attempts >= MAX_ATTEMPTS) {
              console.error(
                `[諦め] ${MAX_ATTEMPTS}回失敗したため処理済みにします: ${entry.title} (${entry.id})`,
              );
              processedIds.add(entry.id);
              attemptCounts.delete(entry.id);
            } else {
              attemptCounts.set(entry.id, attempts);
            }
          }
        }

        // 取得に成功したフィードだけ初回扱いを終える
        initialFeeds.delete(url);

        // processedIds の無制限な増加を防ぐ（古いものから破棄）
        if (processedIds.size > 5000) {
          for (const id of processedIds) {
            processedIds.delete(id);
            if (processedIds.size <= 4000) break;
          }
        }
      } catch (error) {
        console.error(`フィード巡回エラー (${url}):`, error.message);
      }
    }
  } finally {
    monitorRunning = false;
  }
}

async function parseAndSendDetail(detailUrl, title) {
  const config = loadConfig();
  const safeTitle = title ?? "";

  // 1. 無視キーワードのチェック（確定スキップなので処理済みでよい）
  if (config.ignoreKeywords.some((keyword) => safeTitle.includes(keyword))) {
    return true;
  }
  try {
    const response = await fetch(detailUrl, {
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      console.error(`詳細XML取得失敗: HTTP ${response.status} (${detailUrl})`);
      return false; // 次周期に再試行
    }
    const xmlText = await response.text();
    const detailObj = parser.parse(xmlText);
    const head = detailObj.Report?.Head ?? {};
    const eventId = head.EventID != null ? String(head.EventID) : null;
    const infoType = head.InfoType != null ? String(head.InfoType) : null;
    const serial = head.Serial != null ? String(head.Serial) : null;

    let rawRegions = [];
    let overallMaxInt = undefined;
    let type;

    // タイトルに応じて、どの解析ロジックに投げるかを完全に分類するよ
    if (safeTitle.includes("震源") || safeTitle.includes("震度")) {
      type = "earthquake";
      const result = extractEarthquakeRegions(detailObj);
      rawRegions = result.regions;
      overallMaxInt = result.maxInt;
    } else if (config.targetTitles.some((target) => safeTitle.includes(target))) {
      type = "alert";
      rawRegions = extractWeatherWarningRegions(detailObj);
    } else {
      console.log(`========================================`);
      console.log(`[★ 未知のタイトルを検知しました！]`);
      console.log(`タイトル: ${safeTitle}`);
      console.log(`URL: ${detailUrl}`);
      console.log(`========================================`);
      return true;
    }

    // 取消電文は地域が空でもBotへ送り、解除通知を1回だけ出させる
    if (rawRegions.length === 0) {
      if (eventId && (infoType || "").includes("取消")) {
        return await sendToBot({
          type,
          title: safeTitle,
          regions: [],
          status: infoType,
          eventId,
          infoType,
          serial,
        });
      }
      return true;
    }

    // 3桁、4桁、7桁の地域コードのみにフィルター
    const filteredRegions = rawRegions.filter((region) => {
      const codeStr = String(region.code || "");
      return /^(\d{3}|\d{4}|\d{7})$/.test(codeStr);
    });

    if (filteredRegions.length === 0) {
      if (eventId && (infoType || "").includes("取消")) {
        return await sendToBot({
          type,
          title: safeTitle,
          regions: [],
          status: infoType,
          eventId,
          infoType,
          serial,
        });
      }
      return true;
    }

    // 同一地域・同一状態の重複を除く
    const uniqueRegions = [
      ...new Map(
        filteredRegions.map((r) => [
          `${r.code}:${r.status}:${r.maxInt ?? ""}`,
          r,
        ]),
      ).values(),
    ];

    const payload = {
      type: type,
      title: safeTitle,
      regions: uniqueRegions,
      status: infoType || "発表",
      maxInt: overallMaxInt,
      eventId,
      infoType,
      serial,
    };

    return await sendToBot(payload);
  } catch (error) {
    // 【未知の構造によるエラー】パースエラーなどはここに落ちるので、オブジェクトをダンプする
    console.error(
      `[解析エラー] 詳細XMLの解析に失敗しました (${safeTitle}):`,
      error.message,
    );
    console.error("エラーが発生したXMLURL:", detailUrl);
    return false; // 次周期に再試行（上限回数で打ち切り）
  }
}

// 3. 気象警報XMLから「警報」「特別警報」だけを抽出する関数
function extractWeatherWarningRegions(detailObj) {
  const regions = [];

  // 気象庁の気象警報・注意報XMLの標準的な構造（Report.Body.Warning）
  const items = detailObj.Report?.Body?.Warning;

  // もし構造が想定と違っていたら未知の情報としてログを出す
  if (!items) {
    console.warn(
      "[未知のXML構造] Warning項目が見つかりませんでした。詳細をダンプします:",
      JSON.stringify(detailObj?.Report?.Body),
    );
    return regions;
  }

  const itemList = Array.isArray(items) ? items : [items];
  for (const item of itemList) {
    const kinds = item.Kind;
    if (!kinds) continue;

    const kindList = Array.isArray(kinds) ? kinds : [kinds];
    for (const kind of kindList) {
      const statusName = kind.Name || ""; // 例:「大雨警報」「洪水注意報」「大雨特別警報」

      // 【ここがポイント】「警報」または「特別警報」が含まれる場合のみ抽出（注意報はスルー）
      if (
        statusName.includes("注意報") ||
        statusName.includes("警報") ||
        statusName.includes("特別警報")
      ) {
        const areas = kind.Property?.Area;
        if (!areas) continue;

        const areaList = Array.isArray(areas) ? areas : [areas];
        for (const area of areaList) {
          regions.push({
            code: area.Code, // 7桁の市町村コードなど
            name: area.Name,
            status: statusName, // Bot側でそのまま表示に使える
            kindStatus: kind.Status || "", // 発表 / 継続 / 解除
          });
          // 仙台市東部(0410001)のような分割市町村は、登録側の基本コード(0410000)でも照合できるよう追加
          const codeStr = String(area.Code || "");
          if (/^\d{7}$/.test(codeStr) && !codeStr.endsWith("00")) {
            regions.push({
              code: codeStr.slice(0, 5) + "00",
              name: area.Name,
              status: statusName,
              kindStatus: kind.Status || "",
              hidden: true, // 照合専用。表示には出さない
            });
          }
        }
      } else {
        // ★ ここを追加！ 3つ以外のラベルが来たらコンソールに表示して身元を暴く
        console.log(
          `[その他のラベルを検知]: ${statusName} (地域: ${kind.Property?.Area?.Name || "不明"})`,
        );
      }
    }
  }
  return regions;
}

// 引数は URL ではなく、パース済みのオブジェクト（detailObj）を受け取るよ
function extractEarthquakeRegions(detailObj) {
  // 1. 戻り値となる配列を最初にちゃんと定義する（スコープを作る）
  const regions = [];

  // 震度を数値に換算するためのマッピング（関数内に定義しておくよ）
  const intensityMap = {
    1: 1,
    2: 2,
    3: 3,
    4: 4,
    "5-": 5,
    "5+": 6,
    "6-": 7,
    "6+": 8,
    7: 9,
  };

  try {
    // 気象庁XMLの構造から最大震度（MaxInt）を取得
    const maxIntStr = detailObj.Report?.Body?.Intensity?.Observation?.MaxInt;

    if (!maxIntStr) {
      console.log("震度情報が含まれていないか、解析をスキップしました。");
      return { maxInt: undefined, regions: [] };
    }

    const maxIntNum = intensityMap[maxIntStr] || 0;
    console.log(`この地震の最大震度: ${maxIntStr} (数値換算: ${maxIntNum})`);

    if (maxIntNum >= 1) {
        const prefs = detailObj.Report?.Body?.Intensity?.Observation?.Pref;
        if (!prefs) return { maxInt: maxIntStr, regions };

        const prefList = Array.isArray(prefs) ? prefs : [prefs];

        for (const pref of prefList) {
          if (!pref.Area) continue;
          const areas = Array.isArray(pref.Area) ? pref.Area : [pref.Area];

          for (const area of areas) {
            const areaMaxIntStr = area.MaxInt;
            const areaMaxIntNum = intensityMap[areaMaxIntStr] || 0;

            // 対象地域も震度1以上で抽出
            if (areaMaxIntNum >= 1) {
              regions.push({
                code: area.Code,
                name: area.Name,
                status: `震度${areaMaxIntStr}`,
                maxInt: areaMaxIntStr // Bot側の判定用にプロパティを追加
              });
              // 細分区域コード(例:743)は郵便番号側で合成できないため、
              // 登録済みの市町村コード(例:4320500)と一致する City コードも照合用に追加
              const cities = area.City
                ? Array.isArray(area.City)
                  ? area.City
                  : [area.City]
                : [];
              for (const city of cities) {
                const cityMaxIntStr = city.MaxInt || areaMaxIntStr;
                if ((intensityMap[cityMaxIntStr] || 0) >= 1) {
                  regions.push({
                    code: city.Code,
                    name: city.Name,
                    status: `震度${cityMaxIntStr}`,
                    maxInt: cityMaxIntStr,
                    hidden: true, // 照合専用。表示には出さない
                  });
                }
              }
            }
          }
        }
      }
      return { maxInt: maxIntStr, regions };
    } catch (error) {
      console.error("詳細XML解析エラー:", error.message);
      return { maxInt: null, regions: [] };
    }
}
// BotへのPOST送信（共通化）
async function sendToBot(payload) {
  try {
    const response = await fetch(BOT_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok) {
      console.log(
        ` -> Botへの一括通知完了（対象地域数: ${payload.regions.length}）`,
      );
      return true;
    } else {
      console.error(` -> Botがエラーを返しました: ${response.status}`);
      return false;
    }
  } catch (error) {
    console.error(" -> Botコンテナへの送信に失敗しました:", error.message);
    return false;
  }
}

// 60秒ごとにチェック（気象警報も含むため少し頻度を上げる）
console.log("気象庁総合監視モニターが起動しました（60秒周期）");

// 最初の巡回（過去データのスキャン）を実行
await monitorJMA();

// その後は60秒ごとに繰り返し実行する
setInterval(monitorJMA, 60000);

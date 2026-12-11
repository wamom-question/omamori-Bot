import csv
import io
import json
import os
import tempfile
import time
import urllib.request
import zipfile
from urllib.error import HTTPError, URLError

# 日本郵便公式の全国一括UTF-8版ZIPのURL
ZIP_URL = "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip"


def fetch_and_generate_mapping():
    mapping_master = {}

    print("1. 日本郵便の公式サイトから最新のZIPファイルをダウンロード中...")
    try:
        # ユーザーエージェントを設定して403エラーを回避
        req = urllib.request.Request(
            ZIP_URL, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
        )
        with urllib.request.urlopen(req) as response:
            zip_data = response.read()
    except HTTPError as e:
            print(f"HTTPエラーが発生しました (ステータスコード: {e.code}): {e.reason}")
            return
    except URLError as e:
        print(f"ネットワークエラーまたはURLが無効です: {e.reason}")
        return
    except TimeoutError:
        print("ダウンロードがタイムアウトしました。")
        return

    print("2. メモリ上でZIPファイルを解凍中...")
    with zipfile.ZipFile(io.BytesIO(zip_data)) as z:
        # ZIPの中にあるCSVファイル名を取得（通常は utf_ken_all.csv）
        csv_filename = z.namelist()[0]

        print(f"3. CSVファイル『{csv_filename}』の解析を開始します...")
        # ファイルをテキストモードとして読み込む
        with z.open(csv_filename) as f:
            # zipfileで開いたバイナリをUTF-8文字列のストリームに変換
            text_stream = io.TextIOWrapper(f, encoding="utf-8-sig")
            reader = csv.reader(text_stream)

            for row in reader:
                if len(row) < 14:
                    continue

                jis_code = row[0].strip()  # 0番目: 全国地方公共団体コード
                postal_code = row[2].strip()  # 2番目: 郵便番号(7桁)
                update_flag = row[13].strip()  # 13番目: 更新の表示 ("2"は廃止)

                # 廃止データはスキップ
                if update_flag == "2":
                    continue

                if jis_code and postal_code:
                    # 郵便番号の上5桁を切り出し
                    zip5 = postal_code[:5]

                    if zip5 not in mapping_master:
                        mapping_master[zip5] = []

                    # ① 市町村コード形式（JIS5桁 + "00" の7桁 / 例: "4120100"）
                    jma_code_7 = f"{jis_code}00"
                    if jma_code_7 not in mapping_master[zip5]:
                        mapping_master[zip5].append(jma_code_7)

                    # ② 府県予報区形式（JIS上2桁 + "00" の4桁 / 例: "4100"）
                    jma_code_4 = f"{jis_code[:2]}00"
                    if jma_code_4 not in mapping_master[zip5]:
                        mapping_master[zip5].append(jma_code_4)

                    # ③ 地震細分区域形式（JIS上2桁 + "0" の3桁 / 例: "410"）
                    jma_code_3 = f"{jis_code[:2]}0"
                    if jma_code_3 not in mapping_master[zip5]:
                        mapping_master[zip5].append(jma_code_3)

    print("4. JSONマスタファイルへの書き出し中...")
    output_filename = "dist/area_mapping.json"
    os.makedirs(os.path.dirname(output_filename), exist_ok=True)
    # アトミック書き込み: 同一ディレクトリの一時ファイルへ書いてから rename する。
    # 書き込み途中で落ちても、既存の area_mapping.json が壊れない。
    fd, tmp_filename = tempfile.mkstemp(
        dir=os.path.dirname(output_filename), suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(mapping_master, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_filename, output_filename)
    except BaseException:
        try:
            os.unlink(tmp_filename)
        except OSError:
            pass
        raise

    print(f"✨ すべての処理が完了しました！『{output_filename}』を確認してね。")
    print(f"登録された上5桁の総数: {len(mapping_master)} 件")


if __name__ == "__main__":
    while True:
        fetch_and_generate_mapping()
        print("次のアップデートまで24時間待機します...")
        time.sleep(86400)

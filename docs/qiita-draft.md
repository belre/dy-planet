# DynamoDB 2テーブル設計パターン：ControlPlane + DataPlane

<!--
tags: DynamoDB, AWS, データベース設計, サーバーレス, Python
-->

## はじめに

個人開発・スタートアップ規模のアプリで DynamoDB を使うとき、「テーブル設計どうすればいいか」で迷いがちです。

- テーブルを用途ごとに分けると管理コストが増える
- Single Table Design は柔軟だが、アクセスパターンを先に全部決め切る必要がある

この記事では、どちらでもない **「2テーブル構成（ControlPlane + DataPlane）」** を紹介します。個人プロジェクトの株研究アプリを作る中で整理したパターンで、設定管理・イベントログ・チャット履歴・観測値記録がテーブル追加なしに全部入りました。

---

## 設計の考え方

データを2種類に分けます。

| 種類 | 特性 | 例 |
|---|---|---|
| **ControlPlane** | 変化が少なく、参照頻度が高い | ユーザー設定、マスターデータ、依存関係 |
| **DataPlane** | 書き込み頻度が高く、時系列で参照する | 観測値、チャット履歴、タスクログ |

この2つはアクセスパターンもコスト特性も違うので、分けるのが自然です。

---

## ControlPlaneTable

構成データ・マスターデータ用のテーブルです。

| 属性 | 値 |
|---|---|
| PK | `resource_key`（例: `profile#user01`, `theme#01`） |
| SK | `event_key`（例: `config#latest`, `version#2026-01-01T00:00:00Z`） |

**ポイントは SK の使い分けです。**

```
config#latest    → 常に上書き。最新版だけ残したいデータ
version#<日時>  → 上書きしない。変更履歴を自動蓄積
```

これだけで「最新版の取得」と「バージョン履歴」が同じテーブルに共存します。

### GSI

```
index_dependency_ancestor   … 依存関係の逆引き（related_event_key → resource_key）
index_entity_search         … エンティティ単位のアクティビティ検索
index_system_activity_search … リソース単位のアクティビティ検索
```

### コード例（Python）

```python
# 最新版を保存（上書き）
control.put_item(Item={
    "resource_key": "profile#user01",
    "event_key":    "config#latest",
    "value": {"text": "個人投資家", "updatedAt": now},
})

# バージョン履歴として保存（上書きしない）
control.put_item(Item={
    "resource_key": "profile#user01",
    "event_key":    f"version#{now}",
    "value": {"text": "初版", "savedAt": now},
})

# 履歴一覧（新しい順）
control.query(
    KeyConditionExpression=(
        Key("resource_key").eq("profile#user01") &
        Key("event_key").begins_with("version#")
    ),
    ScanIndexForward=False,
)
```

---

## DataPlaneTable

時系列・蓄積データ用のテーブルです。

| 属性 | 値 |
|---|---|
| PK | `event_key_sharded`（例: `observation$0#obs_20260601_abc12345`） |
| SK | `data_type_indexed`（例: `value$0`） |
| TTL | `ttl` 属性（Epoch秒）で自動削除 |

**PK にシャードID（`$0`）を含めているのがポイントです。**  
最初は `$0` 固定の「constant shard」で運用し、書き込みが増えたらシャード数を増やすだけでスケールできます。

### GSI

```
index_publisher_resource_key        … 発行者単位の一覧（observations#user01 など）
index_ancestor_event_key            … スレッド/セッション単位の集約
index_ancestor_event_key_as_timeline … 同上・時系列順
index_unified_timeline              … イベント横断の時系列ビュー
```

`publisher_resource_key` に `{リソース種別}#{userId}` を入れることで、**テーブルを分けずにユーザー間のデータ分離**ができます。

### コード例（Python）

```python
from decimal import Decimal

# 観測値を記録（ユーザーごとに分離）
data.put_item(Item={
    "event_key_sharded":      f"observation$0#{obs_id}",
    "data_type_indexed":      "value$0",
    "publisher_resource_key": f"observations#{user_id}",
    "timeline":               now,
    "value": {
        "key":   "USDJPY",
        "value": Decimal("149.3"),   # boto3はfloat非対応
        "category": "forex",
    },
})

# ユーザーの観測値を新しい順に50件取得
data.query(
    IndexName="index_publisher_resource_key",
    KeyConditionExpression=Key("publisher_resource_key").eq(f"observations#{user_id}"),
    ScanIndexForward=False,
    Limit=50,
)
```

---

## value属性への格納

ドメインオブジェクトは `value` 属性にそのまま入れます。

```python
"value": {
    "id":        obs_id,
    "key":       "WTI",
    "value":     Decimal("82.5"),
    "category":  "commodity",
    "timestamp": now,
}
```

DynamoDB のスキーマ変更なしにドメインモデルを進化させられるのが利点です。フィールドを増やしても、過去データはそのまま残り、アプリ側で `None` チェックするだけで済みます。

---

## 何が入るか

このパターンで以下がすべてカバーできました：

| データ | テーブル | キーパターン |
|---|---|---|
| ユーザープロフィール | Control | `profile#userId` / `config#latest` |
| テーマ定義・設定 | Control | `theme#id` / `config#latest` |
| ポートフォリオ | Control | `portfolio#userId` / `config#latest` |
| ウォッチリスト | Control | `watchlist#userId` / `config#latest` |
| 観測値 | Data | `observation$0#id` / `value$0` |
| チャットセッション | Data | `chat_session$0#id` / `value$0` |
| チャットメッセージ | Data | `chat_message$0#id` / `value$0` |

テーブル数：**2つだけ**。

---

## デプロイ

CloudFormation で管理しています。`Prefix` パラメータでテーブル名を環境ごとに分けられます。

```bash
aws cloudformation deploy \
  --template-file cloudformation/tables.yaml \
  --stack-name my-app-tables \
  --parameter-overrides Prefix=my-app \
  --capabilities CAPABILITY_IAM
```

`DeletionPolicy: Retain` でスタック削除時のデータ消失も防止しています。

---

## ローカル開発（LocalStack）

```bash
# LocalStack 起動
docker compose up -d localstack

# テーブル作成
bash scripts/init-local.sh

# Python サンプル実行
AWS_ENDPOINT_URL=http://localhost:4566 python python/example.py
```

---

## まとめ

| 観点 | この設計 |
|---|---|
| テーブル数 | 2つ固定 |
| アクセスパターン設計 | ControlPlane: SKの使い分け / DataPlane: GSI |
| ユーザー分離 | publisher_resource_key に userId を含める |
| スケール | シャードID（`$0`）を増やすだけ |
| ドメインモデルの変化 | value属性が吸収する |
| コスト | PAY_PER_REQUEST（個人・スタートアップ向け） |

「テーブルを増やさずに済む」より「**何を追加しても同じパターンで書ける**」のが一番の価値だと感じています。新しいデータ種別が出てきたとき、`publisher_resource_key` と `timeline` だけ意識すれば DataPlane に収まります。

テーブル定義・CloudFormation・Python/TypeScript の使用例は [dy-planet](https://github.com/neopossam/dy-planet) にまとめています。

---

*この記事は個人プロジェクトの実装から整理したパターンです。大規模なマルチテナント・高頻度書き込みが求められる場合はシャード設計の見直しが必要になります。*

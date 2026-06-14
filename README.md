# dy-planet

イベント駆動アーキテクチャ向け DynamoDB テーブル設計ライブラリ。

2テーブル構成（ControlPlane + DataPlane）で、設定・状態管理から時系列データの蓄積まで、アプリケーションの典型的なデータパターンをカバーする。

## テーブル設計

### ControlPlaneTable

構成データ・マスターデータ用。テーマ定義・ユーザー設定・依存関係など「変化が少なく参照頻度が高い」データを管理する。

| 項目 | 値 |
|---|---|
| PK | `resource_key` （リソース種別#ID  例: `theme#01`, `profile#user01`） |
| SK | `event_key` （イベント種別#ID  例: `config#latest`, `version#2026-01-01T00:00:00Z`） |
| 課金 | PAY_PER_REQUEST |
| PITR | 有効 |

**GSI:**

| インデックス名 | 用途 |
|---|---|
| `index_dependency_ancestor` | 依存関係の逆引き（`related_event_key` → `resource_key`） |
| `index_entity_search` | エンティティ単位のアクティビティ検索（`entity_key` × 時刻+状態） |
| `index_system_activity_search` | リソース単位のアクティビティ検索（`resource_key` × 時刻+状態） |

**キーパターン例:**

```
resource_key          event_key
─────────────────     ─────────────────────────────────
theme#01              config#latest
profile#user01        config#latest
portfolio#user01      config#latest
watchlist#user01      config#latest
theme#01              version#2026-01-01T00:00:00.000Z
```

---

### DataPlaneTable

時系列・蓄積データ用。観測値・チャット履歴・タスク実行ログなど「書き込み頻度が高く時系列で参照する」データを管理する。

| 項目 | 値 |
|---|---|
| PK | `event_key_sharded` （シャード付きイベントキー  例: `observation$0#obs_20260601_abc12345`） |
| SK | `data_type_indexed` （データ型+インデックス番号  例: `value$0`） |
| 課金 | PAY_PER_REQUEST |
| PITR | 有効 |
| TTL | `ttl` 属性（Epoch秒）で自動削除 |

シャードID（`$0`, `$1`, ...）は書き込みスループットに応じて増やす。現時点では constant shard（`$0` 固定）で運用。

**GSI:**

| インデックス名 | 用途 |
|---|---|
| `index_publisher_resource_key` | 発行者リソース単位の一覧取得（`publisher_resource_key` × `event_key`） |
| `index_ancestor_event_key` | 祖先イベント単位の集約（`ancestor_event_key` × `data_type_indexed`） |
| `index_ancestor_event_key_as_timeline` | 同上・時系列順（`ancestor_event_key` × `timeline`） |
| `index_unified_timeline` | イベント横断の時系列ビュー（`event_key` × `timeline`） |

**キーパターン例:**

```
event_key_sharded                          data_type_indexed   publisher_resource_key
────────────────────────────────────────   ─────────────────   ─────────────────────────
observation$0#obs_20260601_abc12345        value$0             observations#user01
chat_session$0#550e8400-e29b-41d4-a716    value$0             chat_sessions#user01
chat_message$0#550e8400_000001            value$0             chat_session#550e8400-...
task_exec$0#task_20260601_def67890        value$0             task#sample_worker
```

**TTL設定例:**

| データ種別 | 保持期間 |
|---|---|
| チャット履歴 | 90日 |
| タスク実行ログ | 180日 |
| 観測値 | 無期限（TTLなし） |

---

## ローカル開発（LocalStack）

```bash
# 前提: awslocal CLI のインストール
pip install awscli-local

# LocalStack 起動
docker compose up -d localstack

# テーブル作成（デフォルト PREFIX=dy-planet）
bash scripts/init-local.sh

```

起動後は `AWS_ENDPOINT_URL=http://localhost:4566` を設定することで
Python・TypeScript 双方のサンプルコードがそのまま動作する。

```bash
# Python
AWS_ENDPOINT_URL=http://localhost:4566 python python/example.py

# TypeScript (tsx 等で実行)
AWS_ENDPOINT_URL=http://localhost:4566 npx tsx typescript/example.ts
```

---

## デプロイ

```bash
aws cloudformation deploy \
  --template-file cloudformation/tables.yaml \
  --stack-name my-app-tables \
  --parameter-overrides Prefix=my-app \
  --capabilities CAPABILITY_IAM
```

テーブル名・ARNはCloudFormationのOutputsとして `${Prefix}-control-plane-table-name` 等の名前でエクスポートされるため、アプリ側スタックから `Fn::ImportValue` で参照できる。

## 設計思想

- **2テーブル原則**: ControlPlane（構成）とDataPlane（蓄積）を分離し、アクセスパターンとコスト特性を明確に区別する
- **PAY_PER_REQUEST**: 個人・スタートアップ規模では管理コストを最小化するオンデマンド課金を採用
- **DeletionPolicy: Retain**: スタック削除時のデータ消失を防止。テーブルは手動で削除する
- **constant shard**: 単一シャード（`$0`）で開始し、書き込みボトルネックが発生したらシャード数を増やす漸進的スケーリング
- **value属性への格納**: アプリケーションドメインオブジェクトを `value` 属性にそのまま格納し、DynamoDBスキーマの変更なしにドメインモデルを進化させる

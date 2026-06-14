#!/usr/bin/env bash
# LocalStack に ControlPlaneTable と DataPlaneTable を作成する。
# 前提: awslocal CLI がインストール済みであること (pip install awscli-local)
#       docker compose up -d localstack でLocalStackが起動済みであること。
#
# 使い方:
#   PREFIX=my-app bash scripts/init-local.sh

set -euo pipefail

PREFIX="${PREFIX:-dy-planet}"
CONTROL_TABLE="${PREFIX}-control-plane"
DATA_TABLE="${PREFIX}-data-plane"

echo "prefix: ${PREFIX}"
echo "tables: ${CONTROL_TABLE} / ${DATA_TABLE}"
echo ""

# ================================================================
# ControlPlaneTable
# ================================================================
echo "Creating ${CONTROL_TABLE} ..."
awslocal dynamodb create-table \
  --table-name "${CONTROL_TABLE}" \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=resource_key,AttributeType=S \
    AttributeName=event_key,AttributeType=S \
    AttributeName=related_event_key,AttributeType=S \
    AttributeName=entity_key,AttributeType=S \
    AttributeName=event_tag_and_status_as_created_at,AttributeType=S \
  --key-schema \
    AttributeName=resource_key,KeyType=HASH \
    AttributeName=event_key,KeyType=RANGE \
  --global-secondary-indexes \
    '[
      {
        "IndexName": "index_dependency_ancestor",
        "KeySchema": [
          {"AttributeName": "related_event_key", "KeyType": "HASH"},
          {"AttributeName": "resource_key",      "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value"]}
      },
      {
        "IndexName": "index_entity_search",
        "KeySchema": [
          {"AttributeName": "entity_key",                          "KeyType": "HASH"},
          {"AttributeName": "event_tag_and_status_as_created_at",  "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value"]}
      },
      {
        "IndexName": "index_system_activity_search",
        "KeySchema": [
          {"AttributeName": "resource_key",                        "KeyType": "HASH"},
          {"AttributeName": "event_tag_and_status_as_created_at",  "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value"]}
      }
    ]' \
  --output text --query 'TableDescription.TableName' 2>/dev/null \
  && echo "  created." \
  || echo "  already exists, skipped."

# ================================================================
# DataPlaneTable
# ================================================================
echo "Creating ${DATA_TABLE} ..."
awslocal dynamodb create-table \
  --table-name "${DATA_TABLE}" \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=event_key_sharded,AttributeType=S \
    AttributeName=data_type_indexed,AttributeType=S \
    AttributeName=publisher_resource_key,AttributeType=S \
    AttributeName=event_key,AttributeType=S \
    AttributeName=ancestor_event_key,AttributeType=S \
    AttributeName=timeline,AttributeType=S \
  --key-schema \
    AttributeName=event_key_sharded,KeyType=HASH \
    AttributeName=data_type_indexed,KeyType=RANGE \
  --global-secondary-indexes \
    '[
      {
        "IndexName": "index_publisher_resource_key",
        "KeySchema": [
          {"AttributeName": "publisher_resource_key", "KeyType": "HASH"},
          {"AttributeName": "event_key",              "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value"]}
      },
      {
        "IndexName": "index_ancestor_event_key",
        "KeySchema": [
          {"AttributeName": "ancestor_event_key", "KeyType": "HASH"},
          {"AttributeName": "data_type_indexed",  "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value", "sender_resource_key"]}
      },
      {
        "IndexName": "index_ancestor_event_key_as_timeline",
        "KeySchema": [
          {"AttributeName": "ancestor_event_key", "KeyType": "HASH"},
          {"AttributeName": "timeline",           "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "INCLUDE", "NonKeyAttributes": ["value", "sender_resource_key"]}
      },
      {
        "IndexName": "index_unified_timeline",
        "KeySchema": [
          {"AttributeName": "event_key", "KeyType": "HASH"},
          {"AttributeName": "timeline",  "KeyType": "RANGE"}
        ],
        "Projection": {"ProjectionType": "KEYS_ONLY"}
      }
    ]' \
  --output text --query 'TableDescription.TableName' 2>/dev/null \
  && echo "  created." \
  || echo "  already exists, skipped."

awslocal dynamodb update-time-to-live \
  --table-name "${DATA_TABLE}" \
  --time-to-live-specification "Enabled=true,AttributeName=ttl" \
  --output text --query 'TimeToLiveSpecification.TimeToLiveStatus' 2>/dev/null || true

echo ""
echo "init-local 完了"
echo ""
echo "テーブル一覧:"
awslocal dynamodb list-tables --output text --query 'TableNames[]'

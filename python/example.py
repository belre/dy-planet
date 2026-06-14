"""
dy-planet usage example (Python / boto3)

前提:
  pip install boto3
  環境変数 AWS_REGION, CONTROL_PLANE_TABLE, DATA_PLANE_TABLE を設定すること。
  ローカルは AWS_ENDPOINT_URL=http://localhost:4566 で LocalStack に向ける。
"""

import os
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key

CONTROL_TABLE = os.environ.get("CONTROL_PLANE_TABLE", "dy-planet-control-plane")
DATA_TABLE    = os.environ.get("DATA_PLANE_TABLE",   "dy-planet-data-plane")

dynamodb = boto3.resource(
    "dynamodb",
    region_name=os.environ.get("AWS_REGION", "ap-northeast-1"),
    endpoint_url=os.environ.get("AWS_ENDPOINT_URL"),  # LocalStack用。本番では None
)

control = dynamodb.Table(CONTROL_TABLE)
data    = dynamodb.Table(DATA_TABLE)


# ============================================================
# ControlPlaneTable の使い方
# ============================================================

def put_profile(user_id: str, text: str) -> None:
    """ユーザープロフィールを保存する（最新版を config#latest に上書き）"""
    now = datetime.now(timezone.utc).isoformat()
    control.put_item(Item={
        "resource_key": f"profile#{user_id}",
        "event_key":    "config#latest",
        "value": {
            "userId":    user_id,
            "text":      text,
            "updatedAt": now,
        },
    })


def get_profile(user_id: str) -> dict | None:
    """ユーザープロフィールを取得する"""
    res = control.get_item(Key={
        "resource_key": f"profile#{user_id}",
        "event_key":    "config#latest",
    })
    item = res.get("Item")
    return item["value"] if item else None


def save_version(user_id: str, text: str) -> None:
    """バージョン履歴として保存する（event_key にタイムスタンプを使い上書きしない）"""
    now = datetime.now(timezone.utc).isoformat()
    control.put_item(Item={
        "resource_key": f"profile#{user_id}",
        "event_key":    f"version#{now}",
        "value": {
            "userId":    user_id,
            "text":      text,
            "savedAt":   now,
        },
    })


def list_versions(user_id: str) -> list[dict]:
    """バージョン履歴一覧（新しい順）"""
    res = control.query(
        KeyConditionExpression=(
            Key("resource_key").eq(f"profile#{user_id}") &
            Key("event_key").begins_with("version#")
        ),
        ScanIndexForward=False,
    )
    return [item["value"] for item in res.get("Items", [])]


# ============================================================
# DataPlaneTable の使い方
# ============================================================

def put_observation(user_id: str, key: str, value: float | Decimal, category: str) -> str:
    """観測値を記録する"""
    now = datetime.now(timezone.utc).isoformat()
    obs_id = f"obs_{now[:10].replace('-', '')}_{uuid.uuid4().hex[:8]}"
    data.put_item(Item={
        # PK: シャード付きイベントキー
        "event_key_sharded":    f"observation$0#{obs_id}",
        "data_type_indexed":    "value$0",
        # GSI用: 発行者リソースキー（ユーザーごとに分離）
        "event_key":            f"observation#{obs_id}",
        "publisher_resource_key": f"observations#{user_id}",
        "timeline":             now,
        # ドメインオブジェクトをそのまま格納
        "value": {
            "id":        obs_id,
            "key":       key,
            "value":     Decimal(str(value)),  # boto3はfloat非対応のためDecimalに変換
            "category":  category,
            "timestamp": now,
        },
        # TTL なし（観測値は無期限保持）
    })
    return obs_id


def list_observations(user_id: str, limit: int = 50) -> list[dict]:
    """ユーザーの観測値を新しい順に取得する"""
    res = data.query(
        IndexName="index_publisher_resource_key",
        KeyConditionExpression=Key("publisher_resource_key").eq(f"observations#{user_id}"),
        ScanIndexForward=False,
        Limit=limit,
    )
    return [item["value"] for item in res.get("Items", [])]


def put_chat_session(user_id: str, mode: str) -> str:
    """チャットセッションを作成する（TTL 90日）"""
    session_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc).isoformat()
    ttl = int(time.time()) + 90 * 24 * 60 * 60  # 90日後

    data.put_item(Item={
        "event_key_sharded":    f"chat_session$0#{session_id}",
        "data_type_indexed":    "value$0",
        "event_key":            f"chat_session#{session_id}",
        "publisher_resource_key": f"chat_sessions#{user_id}",
        "timeline":             now,
        "value": {
            "sessionId": session_id,
            "userId":    user_id,
            "mode":      mode,
            "createdAt": now,
        },
        "ttl": ttl,  # 自動削除
    })
    return session_id


# ============================================================
# 動作確認
# ============================================================

if __name__ == "__main__":
    user_id = "user01"

    # ControlPlane: プロフィールの保存と取得
    put_profile(user_id, "個人投資家。2025年12月から株式投資を開始。")
    save_version(user_id, "初版プロフィール")
    profile = get_profile(user_id)
    print("profile:", profile)

    versions = list_versions(user_id)
    print("versions:", len(versions), "件")

    # DataPlane: 観測値の記録と取得
    put_observation(user_id, "WTI", Decimal("82.5"), "commodity")
    put_observation(user_id, "USDJPY", Decimal("149.3"), "forex")
    observations = list_observations(user_id)
    print("observations:", [f"{o['key']}={o['value']}" for o in observations])

    # DataPlane: チャットセッション（TTL付き）
    session_id = put_chat_session(user_id, "sparring")
    print("session_id:", session_id)

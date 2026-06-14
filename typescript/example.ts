/**
 * dy-planet usage example (TypeScript / @aws-sdk/lib-dynamodb)
 *
 * 前提:
 *   npm install @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
 *   環境変数 AWS_REGION, CONTROL_PLANE_TABLE, DATA_PLANE_TABLE を設定すること。
 *   ローカルは AWS_ENDPOINT_URL=http://localhost:4566 で LocalStack に向ける。
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';

const CONTROL_TABLE = process.env.CONTROL_PLANE_TABLE ?? 'dy-planet-control-plane';
const DATA_TABLE    = process.env.DATA_PLANE_TABLE   ?? 'dy-planet-data-plane';

const client = new DynamoDBClient({
  region:      process.env.AWS_REGION       ?? 'ap-northeast-1',
  endpoint:    process.env.AWS_ENDPOINT_URL,  // LocalStack用。本番では undefined
});
const doc = DynamoDBDocumentClient.from(client);

// ============================================================
// ControlPlaneTable の使い方
// ============================================================

/** ユーザープロフィールを保存する（最新版を config#latest に上書き） */
async function putProfile(userId: string, text: string): Promise<void> {
  const now = new Date().toISOString();
  await doc.send(new PutCommand({
    TableName: CONTROL_TABLE,
    Item: {
      resource_key: `profile#${userId}`,
      event_key:    'config#latest',
      value: { userId, text, updatedAt: now },
    },
  }));
}

/** ユーザープロフィールを取得する */
async function getProfile(userId: string): Promise<Record<string, unknown> | undefined> {
  const res = await doc.send(new GetCommand({
    TableName: CONTROL_TABLE,
    Key: {
      resource_key: `profile#${userId}`,
      event_key:    'config#latest',
    },
  }));
  return res.Item?.value as Record<string, unknown> | undefined;
}

/** バージョン履歴として保存する（event_key にタイムスタンプを使い上書きしない） */
async function saveVersion(userId: string, text: string): Promise<void> {
  const now = new Date().toISOString();
  await doc.send(new PutCommand({
    TableName: CONTROL_TABLE,
    Item: {
      resource_key: `profile#${userId}`,
      event_key:    `version#${now}`,
      value: { userId, text, savedAt: now },
    },
  }));
}

/** バージョン履歴一覧（新しい順） */
async function listVersions(userId: string): Promise<Record<string, unknown>[]> {
  const res = await doc.send(new QueryCommand({
    TableName:              CONTROL_TABLE,
    KeyConditionExpression: 'resource_key = :pk AND begins_with(event_key, :prefix)',
    ExpressionAttributeValues: {
      ':pk':     `profile#${userId}`,
      ':prefix': 'version#',
    },
    ScanIndexForward: false,
  }));
  return (res.Items ?? []).map((i) => i.value as Record<string, unknown>);
}

// ============================================================
// DataPlaneTable の使い方
// ============================================================

/** 観測値を記録する */
async function putObservation(
  userId: string,
  key: string,
  value: number,
  category: string,
): Promise<string> {
  const now   = new Date().toISOString();
  const obsId = `obs_${now.slice(0, 10).replaceAll('-', '')}_${randomUUID().slice(0, 8)}`;

  await doc.send(new PutCommand({
    TableName: DATA_TABLE,
    Item: {
      // PK: シャード付きイベントキー
      event_key_sharded:     `observation$0#${obsId}`,
      data_type_indexed:     'value$0',
      // GSI用: 発行者リソースキー（ユーザーごとに分離）
      event_key:             `observation#${obsId}`,
      publisher_resource_key: `observations#${userId}`,
      timeline:              now,
      // ドメインオブジェクトをそのまま格納
      value: { id: obsId, key, value, category, timestamp: now },
      // TTL なし（観測値は無期限保持）
    },
  }));
  return obsId;
}

/** ユーザーの観測値を新しい順に取得する */
async function listObservations(
  userId: string,
  limit = 50,
): Promise<Record<string, unknown>[]> {
  const res = await doc.send(new QueryCommand({
    TableName:              DATA_TABLE,
    IndexName:              'index_publisher_resource_key',
    KeyConditionExpression: 'publisher_resource_key = :pk',
    ExpressionAttributeValues: { ':pk': `observations#${userId}` },
    ScanIndexForward: false,
    Limit:            limit,
  }));
  return (res.Items ?? []).map((i) => i.value as Record<string, unknown>);
}

/** チャットセッションを作成する（TTL 90日） */
async function putChatSession(userId: string, mode: string): Promise<string> {
  const sessionId = randomUUID();
  const now       = new Date().toISOString();
  const ttl       = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60; // 90日後

  await doc.send(new PutCommand({
    TableName: DATA_TABLE,
    Item: {
      event_key_sharded:     `chat_session$0#${sessionId}`,
      data_type_indexed:     'value$0',
      event_key:             `chat_session#${sessionId}`,
      publisher_resource_key: `chat_sessions#${userId}`,
      timeline:              now,
      value: { sessionId, userId, mode, createdAt: now },
      ttl,  // 自動削除
    },
  }));
  return sessionId;
}

// ============================================================
// 動作確認
// ============================================================

async function main(): Promise<void> {
  const userId = 'user01';

  // ControlPlane: プロフィールの保存と取得
  await putProfile(userId, '個人投資家。2025年12月から株式投資を開始。');
  await saveVersion(userId, '初版プロフィール');
  const profile  = await getProfile(userId);
  const versions = await listVersions(userId);
  console.log('profile:', profile);
  console.log('versions:', versions.length, '件');

  // DataPlane: 観測値の記録と取得
  await putObservation(userId, 'WTI',    82.5,  'commodity');
  await putObservation(userId, 'USDJPY', 149.3, 'forex');
  const observations = await listObservations(userId);
  console.log('observations:', observations.map((o) => `${o.key}=${o.value}`));

  // DataPlane: チャットセッション（TTL付き）
  const sessionId = await putChatSession(userId, 'sparring');
  console.log('session_id:', sessionId);
}

main().catch(console.error);

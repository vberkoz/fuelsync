import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  BatchWriteCommand
} from '@aws-sdk/lib-dynamodb';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const TABLE_NAME = process.env.TABLE_NAME || 'FuelSyncTable';
const EXCHANGE_RATE_API = 'https://open.er-api.com/v6/latest/USD';

const DEFAULT_CATEGORIES = [
  'Other', 'Accessories', 'Parts', 'Loan', 'License', 'Parking',
  'Registration', 'Service', 'Insurance', 'Fines', 'Wash', 'Tax',
  'Maintenance', 'Repair', 'Tolls'
];

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
  },
  body: JSON.stringify(body)
});

const parseBody = (event) => {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  return JSON.parse(raw || '{}');
};

const getClaims = (event) =>
  event.requestContext?.authorizer?.jwt?.claims ||
  event.requestContext?.authorizer?.claims ||
  {};

const getAuthHeader = (event) =>
  event.headers?.authorization || event.headers?.Authorization || '';

async function getExchangeRate(currency, date) {
  if (!currency || currency === 'USD') return 1.0;
  const targetDate = date || new Date().toISOString().split('T')[0];
  const pk = `EXCHANGE_RATE#${targetDate}`;

  try {
    const cached = await ddb.send(new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: pk, SK: 'RATES' }
    }));
    if (cached.Item?.rates?.[currency]) return cached.Item.rates[currency];

    if (!date || targetDate === new Date().toISOString().split('T')[0]) {
      const res = await fetch(EXCHANGE_RATE_API);
      if (!res.ok) throw new Error('Failed to fetch exchange rates');
      const data = await res.json();
      await ddb.send(new PutCommand({
        TableName: TABLE_NAME,
        Item: { PK: pk, SK: 'RATES', rates: data.rates, lastUpdated: Date.now() }
      }));
      return data.rates?.[currency] || 1.0;
    }
    return 1.0;
  } catch (err) {
    console.error('Exchange rate error:', err);
    return 1.0;
  }
}

function calculateEfficiency(refills) {
  if (refills.length < 2) {
    return {
      current: null, average: null, fullTankOnly: null,
      city: null, highway: null,
      trend: [], cityTrend: [], highwayTrend: [], mixedTrend: []
    };
  }
  const sorted = [...refills].sort((a, b) => a.timestamp - b.timestamp);

  const recent = sorted.slice(-10);
  const totalDist = recent[recent.length - 1].odometer - recent[0].odometer;
  const totalFuel = recent.slice(1).reduce((s, r) => s + (r.volume || 0), 0);
  const average = totalDist > 0 && totalFuel > 0 ? totalDist / totalFuel : null;

  const lastTwo = sorted.slice(-2);
  const curDist = lastTwo[1].odometer - lastTwo[0].odometer;
  const curFuel = lastTwo[1].volume || 0;
  const current = curDist > 0 && curFuel > 0 ? curDist / curFuel : null;

  const fullTanks = sorted.filter((r) => r.isFull);
  let fullTankOnly = null;
  if (fullTanks.length >= 2) {
    const d = fullTanks[fullTanks.length - 1].odometer - fullTanks[0].odometer;
    const f = fullTanks.slice(1).reduce((s, r) => s + (r.volume || 0), 0);
    fullTankOnly = d > 0 && f > 0 ? d / f : null;
  }

  const calcGroup = (arr) => {
    if (arr.length < 2) return null;
    const d = arr[arr.length - 1].odometer - arr[0].odometer;
    const f = arr.slice(1).reduce((s, r) => s + (r.volume || 0), 0);
    return d > 0 && f > 0 ? d / f : null;
  };

  const city = calcGroup(sorted.filter((r) => r.drivingType === 'city'));
  const highway = calcGroup(sorted.filter((r) => r.drivingType === 'highway'));

  const trend = [];
  const cityTrend = [];
  const highwayTrend = [];
  const mixedTrend = [];

  for (let i = 5; i < sorted.length; i++) {
    const seg = sorted.slice(i - 4, i + 1);
    const d = seg[seg.length - 1].odometer - seg[0].odometer;
    const f = seg.slice(1).reduce((s, r) => s + (r.volume || 0), 0);
    if (d > 0 && f > 0) {
      const eff = d / f;
      trend.push(eff);
      const dt = seg[seg.length - 1].drivingType;
      if (dt === 'city') cityTrend.push(eff);
      else if (dt === 'highway') highwayTrend.push(eff);
      else if (dt === 'mixed') mixedTrend.push(eff);
    }
  }

  return { current, average, fullTankOnly, city, highway, trend, cityTrend, highwayTrend, mixedTrend };
}

async function queryAll(params) {
  const items = [];
  let lastKey;
  do {
    const res = await ddb.send(new QueryCommand({ ...params, ExclusiveStartKey: lastKey }));
    if (res.Items) items.push(...res.Items);
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

async function getOrCreateSettings(userId) {
  const res = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: `USER#${userId}`, SK: 'SETTINGS' } }));
  if (res.Item) return res.Item;
  const settings = {
    PK: `USER#${userId}`,
    SK: 'SETTINGS',
    units: 'imperial',
    dateFormat: 'MM/DD/YYYY',
    notifications: true,
    preferredCurrency: 'USD',
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: settings }));
  return settings;
}

async function listRefills(vehicleId, limit = 50, nextTokenIn) {
  const exclusiveStartKey = nextTokenIn
    ? JSON.parse(Buffer.from(nextTokenIn, 'base64').toString('utf8'))
    : undefined;
  const res = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
    ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'REFILL#' },
    ScanIndexForward: false,
    Limit: limit,
    ExclusiveStartKey: exclusiveStartKey
  }));
  const nextToken = res.LastEvaluatedKey
    ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64')
    : undefined;
  return { refills: res.Items || [], nextToken };
}

const RANGE_DAYS = { '30d': 30, '90d': 90, '1y': 365 };

export function parseAnalyticsRange(raw) {
  return raw === '30d' || raw === '90d' || raw === '1y' || raw === 'all' ? raw : 'all';
}

export function filterByRange(items, range, nowMs = Date.now()) {
  const days = RANGE_DAYS[range];
  if (!days) return items;
  const cutoffMs = nowMs - days * 86400000;
  return items.filter((it) => Number(it.timestamp || 0) >= cutoffMs);
}

export function buildStatistics(refills, expenses) {
  const totalFuelCost = refills.reduce((s, r) => s + (r.baseAmount || r.totalCost || 0), 0);
  const totalExpenseCost = expenses.reduce((s, e) => s + (e.baseAmount || e.amount || 0), 0);
  const totalVolume = refills.reduce((s, r) => s + (r.volume || 0), 0);
  return {
    refills: {
      count: refills.length,
      totalCost: totalFuelCost,
      totalVolume,
      avgPricePerUnit: totalVolume > 0 ? totalFuelCost / totalVolume : 0,
      avgCost: refills.length > 0 ? totalFuelCost / refills.length : 0
    },
    expenses: {
      count: expenses.length,
      totalCost: totalExpenseCost,
      avgCost: expenses.length > 0 ? totalExpenseCost / expenses.length : 0
    },
    totals: { allCosts: totalFuelCost + totalExpenseCost },
    efficiency: calculateEfficiency(refills)
  };
}

export function buildCharts(refills, expenses, range = 'all') {
  const buckets = {};
  const efficiency = calculateEfficiency(refills);
  const daily = range === '30d';
  const bucketKey = (ts) => {
    const d = new Date(ts);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    return daily ? `${ym}-${String(d.getDate()).padStart(2, '0')}` : ym;
  };
  for (const r of refills) {
    const k = bucketKey(r.timestamp);
    if (!buckets[k]) buckets[k] = { fuel: 0, expenses: 0, volume: 0 };
    buckets[k].fuel += r.baseAmount || r.totalCost || 0;
    buckets[k].volume += r.volume || 0;
  }
  for (const e of expenses) {
    const k = bucketKey(e.timestamp);
    if (!buckets[k]) buckets[k] = { fuel: 0, expenses: 0, volume: 0 };
    buckets[k].expenses += e.baseAmount || e.amount || 0;
  }
  const sorted = Object.keys(buckets).sort();
  const labels = sorted.map((k) => {
    const [y, mo, day] = k.split('-');
    if (daily) {
      return new Date(parseInt(y, 10), parseInt(mo, 10) - 1, parseInt(day, 10))
        .toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    return new Date(parseInt(y, 10), parseInt(mo, 10) - 1)
      .toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  });
  return {
    fuelConsumption: { labels, data: sorted.map((k) => buckets[k].volume) },
    costs: { labels, fuel: sorted.map((k) => buckets[k].fuel), expenses: sorted.map((k) => buckets[k].expenses) },
    efficiency: {
      labels: efficiency.trend.length ? labels.slice(-efficiency.trend.length) : [],
      data: efficiency.trend
    }
  };
}

const toPosNum = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const toNonNegNum = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function normalizeReminderPayload(body = {}) {
  const vehicleId = typeof body.vehicleId === 'string' ? body.vehicleId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!vehicleId || !title) {
    return { error: 'vehicleId and title are required' };
  }

  const distanceInterval = toPosNum(body.distanceInterval);
  const monthsInterval = toPosNum(body.monthsInterval);
  const lastOdometer = toNonNegNum(body.lastOdometer);
  const lastDate = (typeof body.lastDate === 'string' && body.lastDate.trim() && !Number.isNaN(Date.parse(body.lastDate)))
    ? new Date(body.lastDate).toISOString().slice(0, 10)
    : null;
  const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : null;

  if (distanceInterval !== null || monthsInterval !== null) {
    const type = distanceInterval !== null && monthsInterval !== null
      ? 'dual'
      : distanceInterval !== null
        ? 'odometer'
        : 'date';
    return {
      vehicleId,
      title,
      type,
      ...(distanceInterval !== null ? { distanceInterval } : {}),
      ...(monthsInterval !== null ? { monthsInterval } : {}),
      ...(lastOdometer !== null ? { lastOdometer } : {}),
      ...(lastDate !== null ? { lastDate } : {}),
      unit: unit || (distanceInterval !== null ? 'km' : 'months')
    };
  }

  const legacyType = typeof body.type === 'string' ? body.type.trim() : '';
  const legacyThreshold = toPosNum(body.threshold);
  if (legacyType && legacyThreshold !== null && unit) {
    return {
      vehicleId,
      title,
      type: legacyType,
      threshold: legacyThreshold,
      unit
    };
  }

  return { error: 'Provide a positive distanceInterval, monthsInterval, or legacy type/threshold/unit' };
}

export const handler = async (event) => {
  // Scheduled EventBridge trigger for daily exchange rates
  if (event.source === 'aws.events') {
    await getExchangeRate('UAH');
    return { statusCode: 200, body: 'Exchange rates updated' };
  }

  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';
  const rawPath = event.rawPath || event.path || '/';
  const path = rawPath.replace(/^\/v1(?=\/)/, '').replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') return json(200, {});

  try {
    // Public: Brands
    if (method === 'GET' && path === '/brands') {
      const res = await ddb.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: 'CONFIG#BRANDS', SK: 'CONFIG#BRANDS' }
      }));
      return json(200, { brands: res.Item?.brands || [] });
    }

    // Protected routes require authenticated Cognito user
    const claims = getClaims(event);
    const userId = claims.sub;
    if (!userId) return json(401, { error: 'Unauthorized' });

    // /bootstrap
    if (path === '/bootstrap' && method === 'GET') {
      const requestedVehicleId = event.queryStringParameters?.vehicleId || '';
      const incParam = event.queryStringParameters?.includeRefills;
      const includeRefills = incParam === '1' || incParam === 'true';

      const [vehiclesRes, settings, speculativeRefills] = await Promise.all([
        ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':sk': 'VEHICLE#' }
        })),
        getOrCreateSettings(userId),
        includeRefills && requestedVehicleId ? listRefills(requestedVehicleId, 50) : Promise.resolve(null)
      ]);

      const vehicles = vehiclesRes.Items || [];
      const activeVehicleId = (requestedVehicleId && vehicles.some((v) => v.vehicleId === requestedVehicleId))
        ? requestedVehicleId
        : (vehicles[0]?.vehicleId || '');

      let refillsData = null;
      if (includeRefills && activeVehicleId) {
        refillsData = (activeVehicleId === requestedVehicleId && speculativeRefills)
          ? speculativeRefills
          : await listRefills(activeVehicleId, 50);
      }

      return json(200, {
        vehicles,
        settings,
        activeVehicleId,
        ...(includeRefills ? { refills: refillsData?.refills || [], nextToken: refillsData?.nextToken } : {})
      });
    }

    // /vehicles
    if (path === '/vehicles' && method === 'GET') {
      const res = await ddb.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':sk': 'VEHICLE#' }
      }));
      return json(200, { vehicles: res.Items || [] });
    }

    if (path === '/vehicles' && method === 'POST') {
      const body = parseBody(event);
      const vehicleId = randomUUID();
      const now = new Date().toISOString();
      const vehicle = {
        PK: `USER#${userId}`,
        SK: `VEHICLE#${vehicleId}`,
        vehicleId,
        userId,
        make: body.make,
        model: body.model,
        year: body.year,
        vin: body.vin,
        licensePlate: body.licensePlate,
        fuelType: body.fuelType,
        tankCapacity: body.tankCapacity,
        createdAt: now,
        updatedAt: now
      };
      await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: vehicle }));
      return json(201, { vehicle });
    }

    let m;

    // /vehicles/:id
    if ((m = path.match(/^\/vehicles\/([^/]+)$/))) {
      const vehicleId = m[1];
      if (method === 'GET') {
        const res = await ddb.send(new GetCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` }
        }));
        if (!res.Item) return json(404, { error: 'Vehicle not found' });
        return json(200, { vehicle: res.Item });
      }
      if (method === 'PUT') {
        const body = parseBody(event);
        const fields = ['make', 'model', 'year', 'vin', 'licensePlate', 'fuelType', 'tankCapacity'];
        const expr = [];
        const names = { '#updatedAt': 'updatedAt' };
        const vals = { ':updatedAt': new Date().toISOString() };
        for (const f of fields) {
          if (body[f] !== undefined) {
            expr.push(`#${f} = :${f}`);
            names[`#${f}`] = f;
            vals[`:${f}`] = body[f];
          }
        }
        if (!expr.length) return json(400, { error: 'No valid fields to update' });
        expr.push('#updatedAt = :updatedAt');
        try {
          const res = await ddb.send(new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
            UpdateExpression: `SET ${expr.join(', ')}`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: vals,
            ConditionExpression: 'attribute_exists(PK)',
            ReturnValues: 'ALL_NEW'
          }));
          return json(200, { vehicle: res.Attributes });
        } catch (err) {
          if (err.name === 'ConditionalCheckFailedException') return json(404, { error: 'Vehicle not found' });
          throw err;
        }
      }
      if (method === 'DELETE') {
        try {
          await ddb.send(new DeleteCommand({
            TableName: TABLE_NAME,
            Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
            ConditionExpression: 'attribute_exists(PK)'
          }));
        } catch (err) {
          if (err.name === 'ConditionalCheckFailedException') return json(404, { error: 'Vehicle not found' });
          throw err;
        }
        const items = await queryAll({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}` }
        });
        for (let i = 0; i < items.length; i += 25) {
          await ddb.send(new BatchWriteCommand({
            RequestItems: {
              [TABLE_NAME]: items.slice(i, i + 25).map((it) => ({
                DeleteRequest: { Key: { PK: it.PK, SK: it.SK } }
              }))
            }
          }));
        }
        return json(200, { message: 'Vehicle deleted successfully' });
      }
    }

    // /vehicles/:id/refills
    if ((m = path.match(/^\/vehicles\/([^/]+)\/refills$/))) {
      const vehicleId = m[1];
      if (method === 'GET') {
        const limit = event.queryStringParameters?.limit ? parseInt(event.queryStringParameters.limit, 10) : 50;
        const nextTokenIn = event.queryStringParameters?.nextToken;
        return json(200, await listRefills(vehicleId, limit, nextTokenIn));
      }
      if (method === 'POST') {
        const body = parseBody(event);
        const refillId = randomUUID();
        const timestamp = body.timestamp || Date.now();
        const currency = body.currency || 'USD';
        const exchangeRate = await getExchangeRate(currency);
        const baseAmount = body.totalCost / exchangeRate;
        const refill = {
          PK: `VEHICLE#${vehicleId}`,
          SK: `REFILL#${timestamp}#${refillId}`,
          refillId,
          vehicleId,
          userId,
          odometer: body.odometer,
          volume: body.volume,
          pricePerUnit: body.pricePerUnit,
          totalCost: body.totalCost,
          currency,
          exchangeRate,
          baseAmount,
          fuelType: body.fuelType,
          station: body.station,
          isFull: body.isFull,
          drivingType: body.drivingType,
          timestamp,
          createdAt: new Date(timestamp).toISOString()
        };
        await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: refill }));
        await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
          UpdateExpression: 'SET odometer = :odometer',
          ExpressionAttributeValues: { ':odometer': body.odometer }
        }));
        return json(201, { refill });
      }
    }

    // /vehicles/:id/refills/:refillId
    if ((m = path.match(/^\/vehicles\/([^/]+)\/refills\/([^/]+)$/))) {
      const [, vehicleId, refillId] = m;
      const findRefill = async () => {
        const res = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          FilterExpression: 'refillId = :rid',
          ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'REFILL#', ':rid': refillId }
        }));
        return res.Items?.[0];
      };
      if (method === 'GET') {
        const item = await findRefill();
        return item ? json(200, { refill: item }) : json(404, { error: 'Refill not found' });
      }
      if (method === 'PUT') {
        const existing = await findRefill();
        if (!existing) return json(404, { error: 'Refill not found' });
        const body = parseBody(event);
        const currency = body.currency || 'USD';
        const exchangeRate = await getExchangeRate(currency);
        const baseAmount = body.totalCost / exchangeRate;
        const res = await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: existing.PK, SK: existing.SK },
          UpdateExpression: 'SET odometer = :o, volume = :v, pricePerUnit = :p, totalCost = :tc, currency = :c, exchangeRate = :er, baseAmount = :ba, fuelType = :ft, station = :st, updatedAt = :ua',
          ExpressionAttributeValues: {
            ':o': body.odometer,
            ':v': body.volume,
            ':p': body.pricePerUnit,
            ':tc': body.totalCost,
            ':c': currency,
            ':er': exchangeRate,
            ':ba': baseAmount,
            ':ft': body.fuelType,
            ':st': body.station ?? null,
            ':ua': new Date().toISOString()
          },
          ReturnValues: 'ALL_NEW'
        }));
        await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
          UpdateExpression: 'SET odometer = :odometer',
          ExpressionAttributeValues: { ':odometer': body.odometer }
        }));
        return json(200, { refill: res.Attributes });
      }
      if (method === 'DELETE') {
        const existing = await findRefill();
        if (!existing) return json(404, { error: 'Refill not found' });
        await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: existing.PK, SK: existing.SK } }));
        return json(200, { message: 'Refill deleted successfully' });
      }
    }

    // /vehicles/:id/expenses
    if ((m = path.match(/^\/vehicles\/([^/]+)\/expenses$/))) {
      const vehicleId = m[1];
      if (method === 'GET') {
        const limit = event.queryStringParameters?.limit ? parseInt(event.queryStringParameters.limit, 10) : 50;
        const nextTokenIn = event.queryStringParameters?.nextToken;
        const exclusiveStartKey = nextTokenIn
          ? JSON.parse(Buffer.from(nextTokenIn, 'base64').toString('utf8'))
          : undefined;
        const res = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'EXPENSE#' },
          ScanIndexForward: false,
          Limit: limit,
          ExclusiveStartKey: exclusiveStartKey
        }));
        const nextToken = res.LastEvaluatedKey
          ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64')
          : undefined;
        return json(200, { expenses: res.Items || [], nextToken });
      }
      if (method === 'POST') {
        const body = parseBody(event);
        if (!body.odometer) return json(400, { error: 'Odometer is required' });
        const expenseId = randomUUID();
        const timestamp = body.timestamp || Date.now();
        const currency = body.currency || 'USD';
        const exchangeRate = await getExchangeRate(currency);
        const baseAmount = body.amount / exchangeRate;
        const expense = {
          PK: `VEHICLE#${vehicleId}`,
          SK: `EXPENSE#${timestamp}#${expenseId}`,
          expenseId,
          vehicleId,
          userId,
          category: body.category,
          amount: body.amount,
          currency,
          exchangeRate,
          baseAmount,
          odometer: body.odometer,
          description: body.description,
          taxDeductible: body.taxDeductible || false,
          timestamp,
          createdAt: new Date(timestamp).toISOString()
        };
        await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: expense }));
        await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
          UpdateExpression: 'SET odometer = :odometer',
          ExpressionAttributeValues: { ':odometer': body.odometer }
        }));
        return json(201, { expense });
      }
    }

    // /vehicles/:id/expenses/:expenseId
    if ((m = path.match(/^\/vehicles\/([^/]+)\/expenses\/([^/]+)$/))) {
      const [, vehicleId, expenseId] = m;
      const findExpense = async () => {
        const res = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          FilterExpression: 'expenseId = :eid',
          ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'EXPENSE#', ':eid': expenseId }
        }));
        return res.Items?.[0];
      };
      if (method === 'GET') {
        const item = await findExpense();
        return item ? json(200, { expense: item }) : json(404, { error: 'Expense not found' });
      }
      if (method === 'PUT') {
        const existing = await findExpense();
        if (!existing) return json(404, { error: 'Expense not found' });
        const body = parseBody(event);
        if (!body.odometer) return json(400, { error: 'Odometer is required' });
        const currency = body.currency || 'USD';
        const exchangeRate = await getExchangeRate(currency);
        const baseAmount = body.amount / exchangeRate;
        const res = await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: existing.PK, SK: existing.SK },
          UpdateExpression: 'SET category = :cat, amount = :amt, currency = :cur, exchangeRate = :er, baseAmount = :ba, odometer = :odo, description = :desc, taxDeductible = :td',
          ExpressionAttributeValues: {
            ':cat': body.category,
            ':amt': body.amount,
            ':cur': currency,
            ':er': exchangeRate,
            ':ba': baseAmount,
            ':odo': body.odometer,
            ':desc': body.description ?? null,
            ':td': body.taxDeductible || false
          },
          ReturnValues: 'ALL_NEW'
        }));
        await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: `VEHICLE#${vehicleId}` },
          UpdateExpression: 'SET odometer = :odometer',
          ExpressionAttributeValues: { ':odometer': body.odometer }
        }));
        return json(200, { expense: res.Attributes });
      }
      if (method === 'DELETE') {
        const existing = await findExpense();
        if (!existing) return json(404, { error: 'Expense not found' });
        await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { PK: existing.PK, SK: existing.SK } }));
        return json(200, { message: 'Expense deleted successfully' });
      }
    }

    // /vehicles/:id/statistics
    if ((m = path.match(/^\/vehicles\/([^/]+)\/statistics$/)) && method === 'GET') {
      const vehicleId = m[1];
      const range = parseAnalyticsRange(event.queryStringParameters?.range);
      const [allRefills, allExpenses] = await Promise.all([
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'REFILL#' } }),
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'EXPENSE#' } })
      ]);
      const refills = filterByRange(allRefills, range);
      const expenses = filterByRange(allExpenses, range);
      return json(200, buildStatistics(refills, expenses));
    }

    // /vehicles/:id/charts
    if ((m = path.match(/^\/vehicles\/([^/]+)\/charts$/)) && method === 'GET') {
      const vehicleId = m[1];
      const range = parseAnalyticsRange(event.queryStringParameters?.range);
      const [allRefills, allExpenses] = await Promise.all([
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'REFILL#' }, ScanIndexForward: false }),
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'EXPENSE#' }, ScanIndexForward: false })
      ]);
      const refills = filterByRange(allRefills, range);
      const expenses = filterByRange(allExpenses, range);
      return json(200, buildCharts(refills, expenses, range));
    }

    // /vehicles/:id/analytics (combined statistics + charts in a single query pass)
    if ((m = path.match(/^\/vehicles\/([^/]+)\/analytics$/)) && method === 'GET') {
      const vehicleId = m[1];
      const range = parseAnalyticsRange(event.queryStringParameters?.range);
      const [allRefills, allExpenses] = await Promise.all([
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'REFILL#' }, ScanIndexForward: false }),
        queryAll({ TableName: TABLE_NAME, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VEHICLE#${vehicleId}`, ':sk': 'EXPENSE#' }, ScanIndexForward: false })
      ]);
      const refills = filterByRange(allRefills, range);
      const expenses = filterByRange(allExpenses, range);
      return json(200, {
        statistics: buildStatistics(refills, expenses),
        charts: buildCharts(refills, expenses, range)
      });
    }

    // /users/me
    if (path === '/users/me') {
      if (method === 'GET') {
        const res = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: `USER#${userId}`, SK: 'PROFILE' } }));
        const profile = res.Item || {
          firstName: claims.given_name || '',
          lastName: claims.family_name || '',
          email: claims.email || ''
        };
        return json(200, { profile });
      }
      if (method === 'PUT') {
        const { firstName, lastName } = parseBody(event);
        if (!firstName || !lastName) return json(400, { error: 'First name and last name are required' });
        const profile = {
          PK: `USER#${userId}`,
          SK: 'PROFILE',
          firstName,
          lastName,
          email: claims.email || '',
          updatedAt: Date.now()
        };
        await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: profile }));
        return json(200, { profile });
      }
    }

    // /users/settings
    if (path === '/users/settings') {
      if (method === 'GET') {
        const settings = await getOrCreateSettings(userId);
        return json(200, { settings });
      }
      if (method === 'PUT') {
        const { units, dateFormat, notifications, language, preferredCurrency } = parseBody(event);
        const expr = ['updatedAt = :ua'];
        const vals = { ':ua': Date.now() };
        const names = {};
        if (units !== undefined) { expr.push('units = :u'); vals[':u'] = units; }
        if (dateFormat !== undefined) { expr.push('dateFormat = :df'); vals[':df'] = dateFormat; }
        if (notifications !== undefined) { expr.push('notifications = :n'); vals[':n'] = notifications; }
        if (language !== undefined) { expr.push('#lang = :l'); vals[':l'] = language; names['#lang'] = 'language'; }
        if (preferredCurrency !== undefined) { expr.push('preferredCurrency = :pc'); vals[':pc'] = preferredCurrency; }
        const res = await ddb.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: `USER#${userId}`, SK: 'SETTINGS' },
          UpdateExpression: `SET ${expr.join(', ')}`,
          ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
          ExpressionAttributeValues: vals,
          ReturnValues: 'ALL_NEW'
        }));
        return json(200, { settings: res.Attributes });
      }
    }

    // /reminders
    if (path === '/reminders') {
      if (method === 'GET') {
        const res = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':sk': 'REMINDER#' }
        }));
        return json(200, { reminders: res.Items || [] });
      }
      if (method === 'POST') {
        const normalized = normalizeReminderPayload(parseBody(event));
        if (normalized.error) {
          return json(400, { error: normalized.error });
        }
        const reminderId = `reminder_${Date.now()}`;
        const reminder = {
          PK: `USER#${userId}`,
          SK: `REMINDER#${reminderId}`,
          reminderId,
          userId,
          ...normalized,
          createdAt: new Date().toISOString()
        };
        await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: reminder }));
        return json(201, { reminder });
      }
    }

    if ((m = path.match(/^\/reminders\/([^/]+)$/)) && method === 'DELETE') {
      await ddb.send(new DeleteCommand({
        TableName: TABLE_NAME,
        Key: { PK: `USER#${userId}`, SK: `REMINDER#${m[1]}` }
      }));
      return json(200, { message: 'Reminder deleted' });
    }

    // /categories
    if (path === '/categories') {
      if (method === 'GET') {
        const res = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':sk': 'CATEGORY#' }
        }));
        const custom = (res.Items || []).map((i) => i.name);
        return json(200, { categories: [...DEFAULT_CATEGORIES, ...custom] });
      }
      if (method === 'POST') {
        const { name } = parseBody(event);
        if (!name || !name.trim()) return json(400, { message: 'Category name is required' });
        await ddb.send(new PutCommand({
          TableName: TABLE_NAME,
          Item: { PK: `USER#${userId}`, SK: `CATEGORY#${Date.now()}`, name: name.trim(), createdAt: new Date().toISOString() }
        }));
        return json(200, { category: name.trim() });
      }
    }

    return json(404, { error: `Not found: ${method} ${path}` });
  } catch (err) {
    console.error('Unhandled error:', err);
    return json(500, { error: 'Internal server error' });
  }
};

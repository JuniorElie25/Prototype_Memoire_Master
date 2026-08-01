import Redis from 'ioredis';

export function createRedis() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: 2,
  });

  redis.on('error', (err) =>
    console.error(new Date().toISOString(), '[redis]', err.message)
  );
  redis.on('connect', () =>
    console.log(new Date().toISOString(), '[redis] connecté')
  );

  return redis;
}

import { openApiKeys } from './api-keys.mjs';
import { dataDirectory } from './server-config.mjs';

const USAGE = `Управление API-ключами:
  npm run keys -- create [имя] [--daily N] [--expires 30d|2026-12-31]
  npm run keys -- list
  npm run keys -- rotate <id>
  npm run keys -- revoke <id>

  --daily N        дневной лимит запросов (0 — без ограничения)
  --expires 30d    срок действия через 30 дней или дата в формате 2026-12-31`;

function showKey({ id, key, dailyLimit, expiresAt }) {
  console.log(`ID: ${id}\nКлюч: ${key}`);
  console.log(`Лимит: ${dailyLimit ? `${dailyLimit} запросов в день` : 'без ограничения'}`);
  console.log(`Действует до: ${expiresAt ? new Date(expiresAt).toISOString().slice(0, 10) : 'бессрочно'}`);
  console.log('Сохрани этот ключ: повторно он не выводится.');
}

function parseArgs(args) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split('=', 2);
    if (!['daily', 'expires'].includes(name)) throw new Error(`Неизвестный флаг --${name}.`);
    const value = inline ?? args[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`Флаг --${name} требует значение.`);
    flags[name] = value;
  }
  return { positional, flags };
}

function createOptions(flags) {
  const options = {};
  if (flags.daily !== undefined) {
    if (!/^\d+$/.test(flags.daily) || !Number.isSafeInteger(Number(flags.daily))) {
      throw new Error('--daily: ожидается целое число не меньше 0.');
    }
    options.dailyLimit = Number(flags.daily);
  }
  if (flags.expires !== undefined) {
    const days = /^(\d+)d$/.exec(flags.expires);
    if (days) {
      options.expiresInDays = Number(days[1]);
    } else {
      const date = new Date(flags.expires);
      if (Number.isNaN(date.getTime())) throw new Error('--expires: ожидается количество дней (30d) или дата (2026-12-31).');
      options.expiresAt = date.toISOString();
    }
  }
  return options;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) {
    console.log(USAGE);
    return;
  }
  const { positional, flags } = parseArgs(args);
  const id = positional[0];
  if (!['create', 'list', 'rotate', 'revoke'].includes(command)
      || (command === 'list' && positional.length)
      || (['rotate', 'revoke'].includes(command) && (positional.length !== 1 || !/^(?:default|[a-f0-9]{32})$/.test(id)))
      || (command !== 'create' && Object.keys(flags).length)) {
    throw new Error(USAGE);
  }
  const store = await openApiKeys(dataDirectory());
  try {
    switch (command) {
      case 'create':
        showKey(store.create(positional.join(' '), createOptions(flags)));
        break;
      case 'list':
        console.table(store.list().map(row => ({
          id: row.id,
          name: row.name,
          status: row.status,
          'запросов сегодня': row.requestsToday,
          'лимит в день': row.dailyLimit || '—',
          'действует до': row.expiresAt ? row.expiresAt.slice(0, 10) : '—',
          'последний запрос': row.lastUsedAt ? row.lastUsedAt.slice(0, 19).replace('T', ' ') : '—',
        })));
        if (store.hasExternalKey) console.log('Ключ из GIGACHAT_API_KEY или GIGACHAT_API_KEY_FILE задан отдельно.');
        break;
      case 'rotate':
        showKey(store.rotate(id));
        break;
      case 'revoke':
        store.revoke(id);
        console.log(`Ключ ${id} отозван.`);
        break;
    }
  } finally {
    store.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

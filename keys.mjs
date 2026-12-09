import { openApiKeys } from './api-keys.mjs';
import { dataDirectory } from './server-config.mjs';

const USAGE = `Управление API-ключами:
  npm run keys -- create [имя]
  npm run keys -- list
  npm run keys -- rotate <id>
  npm run keys -- revoke <id>`;

function showKey({ id, key }) {
  console.log(`ID: ${id}\nКлюч: ${key}`);
  console.log('Сохрани этот ключ: повторно он не выводится.');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) {
    console.log(USAGE);
    return;
  }
  const id = args[0];
  if (!['create', 'list', 'rotate', 'revoke'].includes(command)
      || (command === 'list' && args.length)
      || (['rotate', 'revoke'].includes(command) && (args.length !== 1 || !/^(?:default|[a-f0-9]{32})$/.test(id)))) {
    throw new Error(USAGE);
  }
  const store = await openApiKeys(dataDirectory());
  try {
    switch (command) {
      case 'create':
        showKey(store.create(args.join(' ')));
        break;
      case 'list':
        console.table(store.list());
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

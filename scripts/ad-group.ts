import { readFileSync } from 'node:fs';
import { safeParse } from 'valibot';
import { addAdUser, createNetRpc, removeAdUser, taipeiDateString } from '../src/ad-group.ts';
import { loadAppConfig } from '../src/config.ts';
import { isoCalendarDateSchema } from '../src/schemas.ts';

function usage() {
  console.error([
    '用法：',
    '  AD_OPERATOR_USERNAME=<帳號> bun scripts/ad-group.ts remove --user <目標帳號> [--groups-file <檔>] [--group <群組>]',
    '  AD_OPERATOR_USERNAME=<帳號> bun scripts/ad-group.ts add --user <目標帳號> [--groups-file <檔>] [--group <群組>]',
    '  AD_OPERATOR_USERNAME=<帳號> bun scripts/ad-group.ts add --users-date-file <user_date.txt> [--groups-file <檔>]',
    '密碼請透過標準輸入（stdin）傳入第一行，例如：printf "%s\\n" "$PW" | AD_OPERATOR_USERNAME=admin bun scripts/ad-group.ts ...',
  ].join('\n'));
  process.exit(1);
}

function readLines(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
}

function normalizeDateToken(raw: string): string | null {
  const m = raw.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!m) return null;
  const candidate = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return safeParse(isoCalendarDateSchema, candidate).success ? candidate : null;
}

async function readPasswordFromStdin(): Promise<string> {
  const text = await Bun.stdin.text();
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine) throw new Error('請透過標準輸入提供 AD 操作員密碼');
  return firstLine;
}

async function main() {
  const args = process.argv.slice(2);
  const action = args[0];
  if (action !== 'add' && action !== 'remove') usage();

  const users: string[] = [];
  const groups: string[] = [];
  let usersFile: string | undefined;
  let usersDateFile: string | undefined;
  let groupsFile: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    const next = args[i + 1];
    if (flag === '--user' && next) { users.push(next); i++; }
    else if (flag === '--group' && next) { groups.push(next); i++; }
    else if (flag === '--users-file' && next) { usersFile = next; i++; }
    else if (flag === '--users-date-file' && next) { usersDateFile = next; i++; }
    else if (flag === '--groups-file' && next) { groupsFile = next; i++; }
    else usage();
  }

  const config = loadAppConfig(process.env);
  const operator = process.env.AD_OPERATOR_USERNAME?.trim();
  if (!operator || !config.ad.netbiosDomain || !config.ad.dcIp) {
    throw new Error('請設定 AD_OPERATOR_USERNAME 及 config.yml / 環境變數的 AD_NETBIOS_DOMAIN、DC_IP');
  }
  const password = await readPasswordFromStdin();
  const runner = createNetRpc({
    domain: config.ad.netbiosDomain,
    dcIp: config.ad.dcIp,
    credentials: { username: operator, password },
  });

  const targetGroups = groupsFile
    ? [...groups, ...readLines(groupsFile)]
    : (groups.length ? groups : [...config.ad.managedGroups]);

  const targetUsers = new Set<string>(users);
  if (usersFile) {
    for (const line of readLines(usersFile)) targetUsers.add(line);
  }
  if (usersDateFile) {
    const today = taipeiDateString(new Date());
    for (const line of readLines(usersDateFile)) {
      const [user, dateRaw] = line.split(',', 2);
      const dueDate = dateRaw ? normalizeDateToken(dateRaw) : null;
      if (!user?.trim() || !dueDate) continue;
      if (dueDate <= today) {
        targetUsers.add(user.trim());
      } else {
        console.log(`${user.trim()} 尚未到期（${dueDate} > ${today}），略過`);
      }
    }
  }

  if (!targetUsers.size) usage();

  for (const user of targetUsers) {
    const result = action === 'remove'
      ? await removeAdUser(runner, user, targetGroups)
      : await addAdUser(runner, user, targetGroups);
    console.log(JSON.stringify(result));
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : '執行失敗');
  process.exit(1);
});

import { existsSync, readFileSync } from 'node:fs';
import * as v from 'valibot';
import {
  createSchedule,
  DEFAULT_SCHEDULE_CRONS,
  DEFAULT_SCHEDULE_TIMEZONE,
} from './schedule.ts';
import type { CollectionSchedule } from './schedule.ts';

export const DEFAULT_AD_MANAGED_GROUPS = [
  'DDP_HSM',
  'DDP_Altium',
  'DDP_SIMPLIS',
  'DDP_Ansys',
  'DDP_Autodesk',
  'DDP_CADENCE',
  'DDP_SOLIDWORKS',
  'DDP_MTAHWORKS',
  'DDP_MENTOR',
  'DDP_PTC',
  'DDP_ITGITLAB',
  'DDP_SVN',
] as const;

const YamlConfigSchema = v.object({
  collection: v.optional(v.object({
    enabled: v.optional(v.boolean()),
    schedule: v.optional(v.object({
      timezone: v.optional(v.string()),
      crons: v.optional(v.array(v.string())),
    })),
  })),
  ad: v.optional(v.object({
    netbiosDomain: v.optional(v.string()),
    dcIp: v.optional(v.string()),
    dnsSuffix: v.optional(v.string()),
    dnsServers: v.optional(v.array(v.string())),
    managedGroups: v.optional(v.array(v.string())),
  })),
  zentera: v.optional(v.object({
    onlineField: v.optional(v.string()),
    onlineValue: v.optional(v.string()),
    offlineValue: v.optional(v.string()),
    caBundle: v.optional(v.string()),
    insecureTls: v.optional(v.boolean()),
  })),
  profile: v.optional(v.object({
    userInfoUrl: v.optional(v.string()),
  })),
  integration: v.optional(v.object({
    allowRemote: v.optional(v.boolean()),
  })),
});

type YamlConfig = v.InferOutput<typeof YamlConfigSchema>;

export interface AppConfig {
  readonly configPath: string | null;
  readonly collection: {
    readonly enabled: boolean;
    readonly schedule: CollectionSchedule;
  };
  readonly ad: {
    readonly netbiosDomain: string;
    readonly dcIp: string;
    readonly dnsSuffix: string;
    readonly dnsServers: readonly string[];
    readonly managedGroups: readonly string[];
  };
  readonly zentera: {
    readonly onlineField: string;
    readonly onlineValue: string;
    readonly offlineValue: string;
    readonly caBundle?: string;
    readonly insecureTls: boolean;
  };
  readonly profile: {
    readonly userInfoUrl: URL | null;
  };
  readonly integration: {
    readonly allowRemote: boolean;
  };
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`無效的布林環境變數值：${value}`);
}

function parseListEnv(value: string | undefined, separator = ','): string[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  return value.split(separator).map(item => item.trim()).filter(Boolean);
}

export function parseYamlConfig(raw: string): YamlConfig {
  const parsed: unknown = Bun.YAML.parse(raw);
  if (parsed === null || parsed === undefined) return {};
  return v.parse(YamlConfigSchema, parsed);
}

export function loadAppConfig(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string,
): AppConfig {
  const envConfigFile = env.DDP_CONFIG_FILE?.trim();
  const requestedPath = explicitPath ?? (envConfigFile || undefined);
  let resolvedPath: string | null = null;
  let yaml: YamlConfig = {};

  if (requestedPath) {
    if (!existsSync(requestedPath)) {
      throw new Error(`找不到指定的設定檔：${requestedPath}`);
    }
    resolvedPath = requestedPath;
  } else if (existsSync('config.yml')) {
    resolvedPath = 'config.yml';
  }

  if (resolvedPath) {
    yaml = parseYamlConfig(readFileSync(resolvedPath, 'utf8'));
  }

  const enabled = parseBoolEnv(env.DDP_COLLECTION_ENABLED) ?? yaml.collection?.enabled ?? true;
  const timezone = env.DDP_SCHEDULE_TIMEZONE?.trim() || yaml.collection?.schedule?.timezone?.trim() || DEFAULT_SCHEDULE_TIMEZONE;
  const crons = parseListEnv(env.DDP_SCHEDULE_CRONS, ';') ?? yaml.collection?.schedule?.crons ?? [...DEFAULT_SCHEDULE_CRONS];
  const schedule = createSchedule({ timezone, crons });

  const netbiosDomain = (env.AD_NETBIOS_DOMAIN?.trim() || yaml.ad?.netbiosDomain?.trim() || '');
  const dcIp = (env.DC_IP?.trim() || yaml.ad?.dcIp?.trim() || '');
  const dnsSuffix = (env.DNS_SUFFIX?.trim() || yaml.ad?.dnsSuffix?.trim() || '').toLowerCase().replace(/\.$/, '');
  const dnsServers = parseListEnv(env.DDP_DNS_SERVERS) ?? (yaml.ad?.dnsServers?.map(s => s.trim()).filter(Boolean) ?? []);
  const rawManagedGroups = parseListEnv(env.AD_MANAGED_GROUPS)
    ?? (yaml.ad?.managedGroups !== undefined
      ? yaml.ad.managedGroups.map(s => s.trim()).filter(Boolean)
      : [...DEFAULT_AD_MANAGED_GROUPS]);
  const managedGroupMap = new Map<string, string>();
  for (const group of rawManagedGroups) {
    const key = group.toLowerCase();
    if (!managedGroupMap.has(key)) managedGroupMap.set(key, group);
  }
  const managedGroups = [...managedGroupMap.values()];

  const onlineField = env.ZENTERA_ONLINE_FIELD?.trim() || yaml.zentera?.onlineField?.trim() || '';
  const onlineValue = (env.ZENTERA_ONLINE_VALUE?.trim() || yaml.zentera?.onlineValue?.trim() || 'online').toLowerCase();
  const offlineValue = (env.ZENTERA_OFFLINE_VALUE?.trim() || yaml.zentera?.offlineValue?.trim() || 'offline').toLowerCase();
  const caBundle = env.DDP_ZCENTER_CA_BUNDLE?.trim() || yaml.zentera?.caBundle?.trim() || undefined;
  const insecureTls = parseBoolEnv(env.DDP_ZCENTER_INSECURE_TLS) ?? yaml.zentera?.insecureTls ?? false;

  const rawProfileUrl = env.DDP_USER_INFO_URL?.trim() || yaml.profile?.userInfoUrl?.trim() || '';
  const userInfoUrl = rawProfileUrl ? URL.parse(rawProfileUrl) : null;
  if (rawProfileUrl && (!userInfoUrl || !['https:', 'http:'].includes(userInfoUrl.protocol))) {
    throw new Error('人員目錄網址須使用有效的 HTTPS 或 HTTP URL');
  }

  const allowRemote = parseBoolEnv(env.DDP_INTEGRATION_ALLOW_REMOTE) ?? yaml.integration?.allowRemote ?? false;

  return {
    configPath: resolvedPath,
    collection: { enabled, schedule },
    ad: { netbiosDomain, dcIp, dnsSuffix, dnsServers, managedGroups },
    zentera: { onlineField, onlineValue, offlineValue, caBundle, insecureTls },
    profile: { userInfoUrl },
    integration: { allowRemote },
  };
}

#!/usr/bin/env bash
# Integrated Zentera API discovery + RPC-only RDP membership export.
# Hostnames come ONLY from $Customer.listEndServers; no server.txt or positional IPs.
# NO LDAP, NO Kerberos. Requires rpcclient and python3.
set -euo pipefail
CREDENTIAL_FILE="${CREDENTIAL_FILE:-./credentials.json}"
DNS_SUFFIX="${DNS_SUFFIX:-}"
OUTPUT_DIR="${OUTPUT_DIR:-.}"
DC_IP="${DC_IP:-}"
AD_NETBIOS_DOMAIN="${AD_NETBIOS_DOMAIN:-EXAMPLE}"
AD_USERNAME="${AD_USERNAME:-}"
AD_PASSWORD_FILE="${AD_PASSWORD_FILE:-}"
RPC_TIMEOUT="${RPC_TIMEOUT:-25}"
MAX_GROUPS="${MAX_GROUPS:-300}"
MAX_MEMBERS="${MAX_MEMBERS:-20000}"
VM_TIMEOUT="${VM_TIMEOUT:-180}"  # hard wall-clock limit per VM (seconds)
SID_RPC_TIMEOUT="${SID_RPC_TIMEOUT:-4}" # per SID lookup request, seconds
SID_LOOKUP_BUDGET="${SID_LOOKUP_BUDGET:-45}" # total seconds per VM for lookupsids
SID_BATCH_SIZE="${SID_BATCH_SIZE:-24}" # SIDs per rpcclient call
VM_WORKERS="${VM_WORKERS:-2}" # parallel Windows VM workers (keep low to protect DC)
AD_CACHE_WAIT="${AD_CACHE_WAIT:-8}" # seconds to wait for a concurrent group expansion
AD_CACHE_LEASE="${AD_CACHE_LEASE:-190}" # stale in-flight marker TTL


(( $# == 0 )) || { echo "Usage: $0 (VMs come from Zentera API; no arguments)" >&2; exit 2; }
for cmd in rpcclient python3; do command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 2; }; done
[[ -n "$AD_USERNAME" && -n "$DC_IP" && -n "$DNS_SUFFIX" ]] || { echo "Set AD_USERNAME, DC_IP and DNS_SUFFIX" >&2; exit 2; }
[[ "$DNS_SUFFIX" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || { echo "Invalid DNS_SUFFIX" >&2; exit 2; }
[[ -r "$CREDENTIAL_FILE" ]] || { echo "Cannot read CREDENTIAL_FILE: $CREDENTIAL_FILE" >&2; exit 2; }
[[ "$AD_USERNAME" =~ ^[A-Za-z0-9_.@-]+$ && "$AD_NETBIOS_DOMAIN" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "Invalid username/domain" >&2; exit 2; }
umask 077
mkdir -p "$OUTPUT_DIR"
TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT
PASS="$TMP/pass"
AUTH="$TMP/auth"
SERVER_FILE="$TMP/discovered_hosts"
# Phase 1: retrieve complete VM hostname inventory BEFORE authenticating to AD.
# Keep the supplied credentials.json structure and HMAC-SHA1 signing unchanged.
export DNS_SUFFIX
python3 - "$CREDENTIAL_FILE" "$SERVER_FILE" "$OUTPUT_DIR" <<'ZENTERA_API'
from hashlib import sha1
from os.path import expanduser
import base64
import sys
import datetime
import hmac
import json
import requests
import urllib3
import os
import re
import csv
import ipaddress
from pathlib import Path

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

class ZenteraException(Exception):
    def __init__(self, description, request_payload=None, response_message=None, time_observed=None):
        self.description = description
        self.request_payload = request_payload
        self.response_message = response_message
        self.time_observed = time_observed or datetime.datetime.utcnow().replace(microsecond=0).isoformat() + "Z"
    def __expr__(self):
        return self.__dict__
    def __str__(self):
        return json.dumps(self.__dict__, indent=4, sort_keys=False)

def raise_an_exception(http_status_code, api_status, request_payload, response_message):
    description = "HTTP Status Code {} - {} - {}".format(http_status_code, api_status, response_message)
    raise ZenteraException(description, request_payload, response_message)

def send_and_receive(credential, cmd, args, return_http_request_payload=False):
    http_request_payload = compose_http_request_payload(credential, cmd, args)
    http_response = send_http_request(credential, http_request_payload)
    return process_http_response(http_response, http_request_payload, return_http_request_payload)

def compose_http_request_payload(credential, cmd, args):
    http_request_payload = {
        "request": {"cmd": None, "args": None},
        "kid": None, "hmac": None
    }
    http_request_payload["request"]["cmd"] = cmd
    http_request_payload["request"]["args"] = args
    http_request_payload["kid"] = credential.get_api_key_id()
    http_request_payload["hmac"] = calculate_hash_mac(
        credential, json.dumps(http_request_payload["request"])
    ).decode()
    return http_request_payload

def calculate_hash_mac(credential, message):
    return base64.b64encode(
        hmac.new(base64.b64decode(credential.get_secret_key()),
                 message.encode("utf-8"), sha1).digest()
    )

def send_http_request(credential, http_request_payload):
    headers = {"Content-Type": "application/json"}
    payload = json.dumps(http_request_payload).encode("utf-8")
    # Preserved from the provided Zentera script for compatibility.
    # Production recommendation: install trusted CA and change verify to True.
    return requests.post(credential.get_request_url(), timeout=120,
                         verify=False, headers=headers, data=payload)

def process_http_response(http_response, http_request_payload, return_http_request_payload):
    http_response.encoding = "utf-8"
    http_response_payload = http_response.json()
    if (http_response.status_code == 200 or http_response.status_code == 201) \
            and str(http_response_payload.get("status", "")).upper() == "OK":
        if return_http_request_payload:
            return http_response_payload, http_request_payload
        return http_response_payload
    raise_an_exception(
        http_status_code=http_response.status_code,
        api_status=http_response_payload.get("status"),
        request_payload=http_request_payload,
        response_message=http_response_payload.get("message")
    )

class Credentials:
    def __init__(self, api_key_id, secret_key, zcenter_host):
        self.api_key_id = api_key_id
        self.secret_key = secret_key
        self.zcenter_host = zcenter_host
    def get_api_key_id(self):
        return self.api_key_id
    def get_secret_key(self):
        return self.secret_key
    def get_zcenter_host(self):
        return self.zcenter_host
    def get_request_url(self):
        return 'https://%s/zCenter/webapi/doApi' % self.zcenter_host
    def __str__(self):
        return json.dumps({
            "apiKeyId": self.api_key_id,
            "apiSecretKeyBase64": self.secret_key,
            "serviceDomainName": str(self.zcenter_host),
        }, indent=4, sort_keys=True)

def load_credential_from_file(file_name, zcenter_host=None, skip_zcenter_host_if_missing=False):
    try:
        with open(expanduser(file_name)) as file_handle:
            credentials_file_contents = json.load(file_handle)
    except IOError:
        raise IOError("Specified credentials file name not found: {}".format(file_name))
    except Exception:
        raise ValueError("Unable to load credentials JSON document from {}".format(file_name))
    for key in ["apiKeyId", "apiSecretKeyBase64"]:
        if key not in credentials_file_contents:
            raise ValueError("Credentials file {} missing required key: {}".format(file_name, key))
    if zcenter_host is None:
        try:
            zcenter_host = credentials_file_contents["serviceDomainName"]
        except KeyError:
            if not skip_zcenter_host_if_missing:
                raise ValueError("Credentials file {} missing required key: serviceDomainName".format(file_name))
            zcenter_host = None
    credentials = Credentials(
        api_key_id=credentials_file_contents["apiKeyId"],
        secret_key=credentials_file_contents["apiSecretKeyBase64"],
        zcenter_host=zcenter_host,
    )
    return credentials

def customer_list_endservers(credentials):
    cmd = "$Customer.listEndServers"
    args = {}
    return send_and_receive(credentials, cmd, args)

def main():
    credentials = load_credential_from_file(sys.argv[1])
    response = customer_list_endservers(credentials)
    data = response.get("data")
    if not isinstance(data, list):
        raise ValueError("Zentera API response 'data' is not a list; aborting")
    if not data:
        raise ValueError("Zentera API returned no VM entries; aborting")
    # Some Zentera entries have no usable Windows hostname. Preserve these
    # in a review report and continue with valid entries instead of aborting.
    # API credentials and request payload are never written to the report.
    pattern = re.compile(r'^[A-Za-z0-9][A-Za-z0-9-]{0,62}$')
    suffix = os.environ["DNS_SUFFIX"].strip().strip(".").lower()
    unique = {}
    rejected = []
    normalized_fqdn = 0
    duplicate_count = 0

    for index, item in enumerate(data, 1):
        identifier = item.get("endServerId", "") if isinstance(item, dict) else ""
        original = item.get("hostname") if isinstance(item, dict) else None
        reason = None
        host = original.strip().rstrip(".") if isinstance(original, str) else ""
        if not host:
            reason = "missing_or_empty_hostname"
        else:
            try:
                ipaddress.ip_address(host)
                reason = "ip_address_not_hostname"
            except ValueError:
                pass
            if reason is None and "." in host:
                if host.lower().endswith("." + suffix):
                    host = host[:-(len(suffix) + 1)]
                    normalized_fqdn += 1
                else:
                    reason = "fqdn_suffix_mismatch"
            if reason is None and (not pattern.fullmatch(host) or host.isdigit()):
                reason = "invalid_short_hostname"
        if reason is not None:
            rejected.append((index, str(identifier)[:120],
                             str(original or "")[:200], reason))
            continue
        key = host.casefold()
        if key in unique:
            duplicate_count += 1
            continue
        unique[key] = host

    report = Path(sys.argv[3]) / "zentera_hostname_rejected.csv"
    if rejected:
        with report.open("w", newline="", encoding="utf-8-sig") as f:
            writer = csv.writer(f)
            writer.writerow(["api_index", "endServerId", "hostname", "reason"])
            writer.writerows(rejected)
        print(f"WARNING: {len(rejected)} Zentera entries excluded. Details: {report}",
              file=sys.stderr)
        for index, identifier, hostname, reason in rejected[:5]:
            print(f"  index={index} endServerId={identifier!r} "
                  f"hostname={hostname!r} reason={reason}",file=sys.stderr)
    elif report.exists():
        report.unlink()  # avoid stale report from a previous successful run
    if not unique:
        raise ValueError("No usable hostnames returned by Zentera; nothing to query")
    with open(sys.argv[2], "w", encoding="utf-8") as out:
        out.write("\n".join(unique.values()) + "\n")
    print(f"Zentera discovery: total={len(data)} valid_unique={len(unique)} "
          f"normalized_fqdn={normalized_fqdn} duplicates={duplicate_count} "
          f"excluded={len(rejected)}", file=sys.stderr)

if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        # Never output exception request_payload or HMAC or credential data.
        message = str(e.description) if isinstance(e, ZenteraException) else str(e)
        print("ERROR: Zentera discovery failed: " + message, file=sys.stderr)
        sys.exit(1)
ZENTERA_API

[[ -s "$SERVER_FILE" ]] || { echo "Zentera returned no usable VM list" >&2; exit 1; }

if [[ -n "$AD_PASSWORD_FILE" ]]; then
  [[ -r "$AD_PASSWORD_FILE" ]] || { echo "Unreadable AD_PASSWORD_FILE" >&2; exit 2; }
  cp -- "$AD_PASSWORD_FILE" "$PASS"
  python3 - "$PASS" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]); v=p.read_bytes()
if v.endswith(b'\r\n'): v=v[:-2]
elif v.endswith(b'\n'): v=v[:-1]
if not v or b'\r' in v or b'\n' in v: sys.exit("Invalid password file")
p.write_bytes(v)
PY
else
  [[ -t 0 ]] || { echo "Interactive TTY required, or configure AD_PASSWORD_FILE" >&2; exit 2; }
  IFS= read -r -s -p "AD password (${AD_NETBIOS_DOMAIN}\\${AD_USERNAME}): " passwd
  printf '\n' >&2
  [[ -n "$passwd" && "$passwd" != *$'\n'* && "$passwd" != *$'\r'* ]] || exit 2
  printf '%s' "$passwd" > "$PASS"
  unset passwd
fi
{
  printf 'username = %s\n' "$AD_USERNAME"
  printf 'domain = %s\n' "$AD_NETBIOS_DOMAIN"
  printf 'password = '
  cat "$PASS"
  printf '\n'
} > "$AUTH"
chmod 600 "$AUTH" "$PASS"

export SERVER_FILE DNS_SUFFIX OUTPUT_DIR DC_IP AD_NETBIOS_DOMAIN RPC_TIMEOUT MAX_GROUPS MAX_MEMBERS VM_TIMEOUT SID_RPC_TIMEOUT SID_LOOKUP_BUDGET SID_BATCH_SIZE VM_WORKERS AD_CACHE_WAIT AD_CACHE_LEASE
python3 - "$AUTH" <<'PY'
import csv, datetime, ipaddress, os, re, socket, subprocess, sys, multiprocessing, signal, time
from pathlib import Path
from collections import deque
AUTH=sys.argv[1]
HOSTS=Path(os.environ['SERVER_FILE'])
DC=os.environ['DC_IP'].strip()
DNS_SUFFIX=os.environ['DNS_SUFFIX'].strip().rstrip('.')
OUT=Path(os.environ['OUTPUT_DIR'])
TIMEOUT=max(1,int(os.environ['RPC_TIMEOUT']))
MAX_GROUPS=max(1,int(os.environ['MAX_GROUPS']))
MAX_MEMBERS=max(1,int(os.environ['MAX_MEMBERS']))
VM_TIMEOUT=max(10,int(os.environ['VM_TIMEOUT']))
SID_RPC_TIMEOUT=max(1,int(os.environ['SID_RPC_TIMEOUT']))
SID_LOOKUP_BUDGET=max(1,int(os.environ['SID_LOOKUP_BUDGET']))
SID_BATCH_SIZE=min(32,max(1,int(os.environ['SID_BATCH_SIZE'])))
VM_WORKERS=min(4,max(1,int(os.environ['VM_WORKERS'])))
AD_CACHE_WAIT=max(0.0,float(os.environ['AD_CACHE_WAIT']))
AD_CACHE_LEASE=max(VM_TIMEOUT+10,float(os.environ['AD_CACHE_LEASE']))
stamp=datetime.datetime.now().strftime('%Y%m%d%H%M%S')
csv_path=OUT/f'RDP_{stamp}.csv'
log_path=OUT/f'RDP_{stamp}.errors.log'
errors=0
SID_RE=re.compile(r'S-\d+(?:-\d+){2,}')
RID_RE=re.compile(r'rid:\s*\[\s*(0x[0-9a-fA-F]+|\d+)\s*\]',re.I)
RPC_ERROR=re.compile(r'\b(?:NT_STATUS_[A-Z0-9_]+|WERR_[A-Z0-9_]+)\b')
# e.g. S-1-5-21-... DOMAIN\username (1), or (SidTypeUser)
TYPE_ALIASES={'SIDTYPEUSER':1,'SIDTYPEGROUP':2,'SIDTYPEALIAS':4,'SIDTYPECOMPUTER':9,
              'SID_TYPE_USER':1,'SID_TYPE_DOM_GRP':2,'SID_TYPE_ALIAS':4}
lookup_cache={}
lookup_spent=0.0
lookup_error_count=0
shared_ad_cache=None
shared_ad_lock=None
cache_stats={'hit':0,'miss':0,'wait':0,'bypass':0,'stored':0,'not_stored':0}
cache_nonportable=False

def issue(msg):
    global errors
    errors+=1
    with log_path.open('a',encoding='utf8') as f: f.write(msg.replace('\n',' ')+'\n')
    print('ERROR:',msg,file=sys.stderr)

def ipv4(value):
    try:
        return str(ipaddress.IPv4Address(value.strip()))
    except ipaddress.AddressValueError:
        raise ValueError('Invalid IPv4 address: '+value)

def address_for(host):
    # Accept IP internally (DC and resolved hosts), or turn a short hostname
    # into an FQDN and resolve it. server.txt still accepts short names ONLY.
    try:
        return ipv4(host)
    except ValueError:
        pass
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,62}', host):
        raise RuntimeError(f'Unexpected RPC target identifier: {host!r}')
    return resolve_hostname(host)

def resolve_hostname(host):
    fqdn=f'{host}.{DNS_SUFFIX}'
    try:
        addresses=sorted({entry[4][0] for entry in socket.getaddrinfo(
            fqdn, 445, family=socket.AF_INET, type=socket.SOCK_STREAM)})
    except socket.gaierror as e:
        raise RuntimeError(f'DNS lookup failed for {fqdn}: {e}') from e
    if not addresses:
        raise RuntimeError(f'No IPv4 A record for {fqdn}')
    if len(addresses)!=1:
        raise RuntimeError(f'Ambiguous A records for {fqdn}: {", ".join(addresses)}; refusing to guess')
    return addresses[0]

def rpc(host,command, timeout_seconds=None):
    ip=address_for(host)
    argv=['rpcclient','--use-kerberos=off','-A',AUTH,
          '-I',ip,'-c',command,host]
    try:
        p=subprocess.run(argv,capture_output=True,text=True,encoding='utf8',errors='replace',
                         timeout=timeout_seconds or TIMEOUT,check=False)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f'{host} ({ip}): {command}: timeout ({timeout_seconds or TIMEOUT}s)')
    except OSError as e:
        raise RuntimeError(f'{host} ({ip}): execution error: {e}')
    out=p.stdout.strip()
    err=p.stderr.strip()
    status=RPC_ERROR.findall(out+'\n'+err)
    if p.returncode!=0 or status:
        raise RuntimeError(f'{host} ({ip}): {command}: rc={p.returncode}; {err[:300]} {out[:300]}')
    return out

def parse_sid_lookup(raw, expected):
    # Samba typically prints: S-1-5-21-... DOMAIN\\user (1)
    result={}
    for line in raw.splitlines():
        m=re.match(r'^\s*(S-\d+(?:-\d+){2,})\s+(.+?)\s+\(([^)]+)\)\s*$',line,re.I)
        if not m or m.group(1) not in expected:
            continue
        sid,name,kind=m.group(1),m.group(2).strip(),m.group(3).strip()
        typ=int(kind) if kind.isdecimal() else TYPE_ALIASES.get(kind.upper().replace(' ','_'))
        if typ in (1,2,4) and name and '*unknown*' not in name.lower() and name!=sid:
            result[sid]=(name,typ)
    return result

def lookup_many(sids, preferred):
    """Resolve many SIDs in one Samba process, then bounded second endpoint.

    Unknowns are cached as errors; batches that fail are recorded, not silently
    discarded. No potentially expensive per-SID retries after batch failure.
    """
    global lookup_spent, lookup_error_count
    wanted=list(dict.fromkeys(sids))
    remaining=[sid for sid in wanted if sid not in lookup_cache]
    # Windows host first for its local SAM SID, DC first for AD SID.
    for host in dict.fromkeys((preferred, DC)):
        if not remaining:
            break
        next_missing=[]
        for pos in range(0,len(remaining),SID_BATCH_SIZE):
            chunk=remaining[pos:pos+SID_BATCH_SIZE]
            remaining_budget=SID_LOOKUP_BUDGET-lookup_spent
            if remaining_budget<=0:
                next_missing.extend(chunk)
                continue
            started=time.monotonic()
            try:
                raw=rpc(host,'lookupsids '+' '.join(chunk),
                        timeout_seconds=max(0.1,min(SID_RPC_TIMEOUT,remaining_budget)))
                resolved=parse_sid_lookup(raw,set(chunk))
            except Exception as e:
                resolved={}
                # Errors are accumulated per SID only if all endpoints fail.
            finally:
                lookup_spent+=time.monotonic()-started
            for sid in chunk:
                if sid in resolved:
                    lookup_cache[sid]=resolved[sid]
                else:
                    next_missing.append(sid)
        remaining=next_missing
    for sid in remaining:
        lookup_error_count+=1
        lookup_cache[sid]=f'SID {sid} unresolved (type 8, inaccessible, or lookup timed out)'
    return {sid:lookup_cache[sid] for sid in wanted}

def resolve(sid, preferred):
    record=lookup_many([sid], preferred)[sid]
    if isinstance(record,str):
        raise RuntimeError(record)
    return record

def parse_alias_sids(raw):
    # A successful empty alias normally emits no sid lines.
    lines=[x.strip() for x in raw.splitlines() if x.strip()]
    found=[]
    for line in lines:
        m=re.search(r'\bsid:\s*\[\s*(S-\d+(?:-\d+){2,})\s*\]',line,re.I)
        if m:found.append(m.group(1))
        elif SID_RE.search(line) and 'sid:' in line.lower():
            raise ValueError(f'Unparseable SID row: {line}')
    if lines and not found:
        raise ValueError(f'Unrecognized queryaliasmem output: {raw[:200]}')
    return list(dict.fromkeys(found))

def domain_sid():
    raw=rpc(DC,'lsaquery')
    match=re.search(r'Domain Sid:\s*(S-\d+(?:-\d+){2,})',raw,re.I)
    if not match: raise RuntimeError(f'No domain SID found in DC lsaquery: {raw[:250]}')
    return match.group(1)

def member_sids(group_sid,kind,ad_sid,winhost,local_sid):
    if group_sid.startswith(ad_sid+'-'):
        owner=DC
    elif local_sid and group_sid.startswith(local_sid+'-'):
        owner=winhost
    else:
        raise RuntimeError(f'Foreign-domain group cannot be expanded via this single DC: {group_sid}')
    rid=group_sid.rsplit('-',1)[-1]
    if kind==2:
        raw=rpc(owner,'querygroupmem '+rid)
        # Expected: rid:[0x...] attr:[...]
        results=[]
        lines=[s.strip() for s in raw.splitlines() if s.strip()]
        for line in lines:
            m=RID_RE.search(line)
            if m:
                results.append((ad_sid if owner==DC else local_sid)+'-'+str(int(m.group(1),0)))
            else:
                raise ValueError('Unrecognized querygroupmem output: '+line[:200])
        return list(dict.fromkeys(results))
    if kind==4:
        return parse_alias_sids(rpc(owner,'queryaliasmem domain '+rid))
    raise RuntimeError(f'Not a SAMR group type: {kind}')

def expand_ad_group_cached(group_sid, group_kind, winhost, ad_sid, local_sid):
    """Share only complete domain AD group expansions within this invocation.

    Single-flight permits one process to populate a group while other workers
    wait briefly. An orphaned reservation cannot block every future worker.
    """
    global errors, cache_nonportable
    if not group_sid.startswith(ad_sid+'-') or shared_ad_cache is None:
        cache_stats['bypass']+=1
        return users_in_group(group_sid,group_kind,winhost,ad_sid,local_sid)
    key=f'{ad_sid}|{group_sid}|{group_kind}'
    owner=False
    deadline=time.monotonic()+AD_CACHE_WAIT
    while True:
        with shared_ad_lock:
            record=shared_ad_cache.get(key)
            if record is not None and record[0]=='ready':
                cache_stats['hit']+=1
                return list(record[1])
            if record is None or (record[0]=='busy' and time.time()-record[1]>AD_CACHE_LEASE):
                shared_ad_cache[key]=('busy',time.time())
                cache_stats['miss']+=1
                owner=True
                break
        if time.monotonic()>=deadline:
            cache_stats['bypass']+=1
            break
        cache_stats['wait']+=1
        time.sleep(0.15)
    before=errors
    cache_nonportable=False
    try:
        users=users_in_group(group_sid,group_kind,winhost,ad_sid,local_sid)
    except BaseException:
        if owner:
            with shared_ad_lock:
                current=shared_ad_cache.get(key)
                if current and current[0]=='busy':
                    shared_ad_cache.pop(key,None)
        raise
    if errors==before and not cache_nonportable:
        with shared_ad_lock:
            existing=shared_ad_cache.get(key)
            if existing is None or existing[0]!='ready':
                shared_ad_cache[key]=('ready',tuple(users))
                cache_stats['stored']+=1
    else:
        cache_stats['not_stored']+=1
        if owner:
            with shared_ad_lock:
                current=shared_ad_cache.get(key)
                if current and current[0]=='busy':
                    shared_ad_cache.pop(key,None)
    return users

# A direct group is always retained as groupname even when recursively expanding.
def users_in_group(group_sid,group_kind,winhost,ad_sid,local_sid):
    """Expand resolvable users, reporting each unknown child SID independently.

    If any child fails, this group is INCOMPLETE. Already resolved users are
    returned, not thrown away. The .errors.log MUST accompany the CSV.
    """
    global cache_nonportable
    pending=deque([(group_sid,group_kind)])
    visited=set()
    users=set()
    while pending:
        sid,typ=pending.popleft()
        if sid in visited:continue
        visited.add(sid)
        if len(visited)>MAX_GROUPS:
            issue(f'{winhost} group {group_sid}: MAX_GROUPS exceeded; partial result')
            break
        try:
            children=member_sids(sid,typ,ad_sid,winhost,local_sid)
        except Exception as e:
            issue(f'{winhost} group {group_sid} nested-group SID {sid}: {e}; partial result')
            continue
        # Bulk resolve this whole group, including unknown SID children.
        if any(not child.startswith(ad_sid+'-') for child in children):
            cache_nonportable=True
        lookup_many(children,winhost)
        for child_sid in children:
            try:
                name,child_kind=resolve(child_sid,winhost)
            except Exception as e:
                issue(f'{winhost} group {group_sid} child SID {child_sid}: {e}; partial result')
                continue
            if child_kind==1:
                users.add(name.split('\\',1)[-1])
                if len(users)>MAX_MEMBERS:
                    issue(f'{winhost} group {group_sid}: MAX_MEMBERS exceeded; partial result')
                    return sorted(users,key=str.casefold)
            elif child_kind in (2,4):
                pending.append((child_sid,child_kind))
            else:
                issue(f'{winhost} group {group_sid}: unsupported child SID {child_sid} type={child_kind}; partial result')
    return sorted(users,key=str.casefold)

def process_host(hostname, ad_sid, temp_rows, cache_proxy, cache_lock):
    """Child worker: process exactly one VM; write rows to a private temp file."""
    global errors, lookup_cache, lookup_spent, lookup_error_count, shared_ad_cache, shared_ad_lock, cache_stats, cache_nonportable
    errors = 0
    lookup_spent = 0.0
    lookup_error_count = 0
    lookup_cache = {}  # bounded lifetime per VM
    shared_ad_cache = cache_proxy
    shared_ad_lock = cache_lock
    cache_stats = {'hit':0,'miss':0,'wait':0,'bypass':0,'stored':0,'not_stored':0}
    cache_nonportable = False
    os.setsid()  # own process group: parent can kill RPC children on timeout
    try:
        target_ip = resolve_hostname(hostname)
        print(f'Processing {hostname}.{DNS_SUFFIX} -> {target_ip}', file=sys.stderr, flush=True)
        local_raw = rpc(target_ip, 'lsaquery')
        lm = re.search(r'Domain Sid:\s*(S-\d+(?:-\d+){2,})', local_raw, re.I)
        local_sid = lm.group(1) if lm else ''
        if not local_sid:
            issue(f'{hostname} local machine SID not found; local groups may not expand')
        top = parse_alias_sids(rpc(target_ip, 'queryaliasmem builtin 0x22b'))
        # Bulk resolve direct RDP members: one rpcclient per SID_BATCH_SIZE,
        # rather than two connections for every unknown SID.
        lookup_many(top, target_ip)
        seen = set()
        with open(temp_rows, 'w', newline='', encoding='utf-8') as output:
            writer = csv.writer(output)
            for sid in top:
                try:
                    principal, typ = resolve(sid, target_ip)
                    group = principal.split('\\', 1)[-1]
                    if typ == 1:
                        rows = [(hostname, group, group)]
                    elif typ in (2, 4):
                        print(f'  {hostname}: expanding {group} ({sid})',
                              file=sys.stderr, flush=True)
                        users = expand_ad_group_cached(sid, typ, target_ip, ad_sid, local_sid)
                        rows = [(hostname, group, u) for u in users]
                        print(f'  {hostname}: {group} -> {len(rows)} users',
                              file=sys.stderr, flush=True)
                    else:
                        raise RuntimeError(f'Unsupported direct member type {typ}: {principal}')
                    for row in rows:
                        if row not in seen:
                            writer.writerow(row)
                            seen.add(row)
                    output.flush()
                except Exception as e:
                    issue(f'{hostname} SID {sid}: {e}')
    except Exception as e:
        issue(f'{hostname}: {e}')
    print(f'  {hostname}: SID lookup time={lookup_spent:.1f}s '
          f'unresolved={lookup_error_count} cached={len(lookup_cache)} '
          f'AD cache hits={cache_stats["hit"]} misses={cache_stats["miss"]} '
          f'stores={cache_stats["stored"]} partial_not_cached={cache_stats["not_stored"]} '
          f'waits={cache_stats["wait"]} bypass={cache_stats["bypass"]}',
          file=sys.stderr,flush=True)
    sys.exit(1 if errors else 0)


def stop_worker(worker):
    """Terminate the whole worker process group, including stuck rpcclient."""
    try:
        os.killpg(worker.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    worker.join(3)
    if worker.is_alive():
        try:
            os.killpg(worker.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        worker.join(3)
    if worker.is_alive():
        worker.kill()
        worker.join(2)


if __name__ == '__main__':
    # Use fork so the worker inherits RPC functions and authentication paths,
    # and never writes directly into the final CSV.
    ctx = multiprocessing.get_context('fork')
    cache_manager = ctx.Manager()
    shared_ad_cache = cache_manager.dict()
    shared_ad_lock = cache_manager.RLock()
    with csv_path.open('w', newline='', encoding='utf-8-sig') as csv_f:
        writer = csv.writer(csv_f)
        writer.writerow(['hostname', 'groupname', 'username'])
        csv_f.flush()
        try:
            ipv4(DC)
            ad_sid = domain_sid()
            print(f'AD domain SID: {ad_sid}', file=sys.stderr, flush=True)
        except Exception as e:
            issue('DC RPC failed: ' + str(e))
            print(f'CSV: {csv_path}\nErrors: {log_path}')
            sys.exit(1)

        try:
            targets = HOSTS.read_text(encoding='utf-8-sig').splitlines()
        except (OSError, UnicodeError) as e:
            issue(f'Cannot read discovered VM list: {e}')
            targets = []

        processed_hosts=set()
        jobs=[]
        for index, raw_host in enumerate(targets, 1):
            hostname=raw_host.strip()
            if not hostname or hostname.startswith('#'):
                continue
            if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,62}',hostname) or hostname.isdigit():
                issue(f'Invalid short VM hostname: {hostname}')
                continue
            if hostname.casefold() in processed_hosts:
                continue
            processed_hosts.add(hostname.casefold())
            jobs.append((index,hostname))

        active=[]
        job_iter=iter(jobs)
        def finalize(job,timed_out):
            global errors
            index,hostname,worker,started,temp_rows=job
            if timed_out:
                stop_worker(worker)
                issue(f'{hostname}: VM_TIMEOUT exceeded ({VM_TIMEOUT}s); continuing')
            elif worker.exitcode is None or worker.exitcode < 0:
                issue(f'{hostname}: worker abnormal exit {worker.exitcode}')
            elif worker.exitcode != 0:
                errors+=1  # child writes detailed .errors.log
            if not timed_out and worker.exitcode is not None and worker.exitcode>=0:
                try:
                    if os.path.exists(temp_rows):
                        with open(temp_rows,newline='',encoding='utf-8') as f:
                            rows=list(csv.reader(f))
                        if any(len(row)!=3 for row in rows):
                            raise ValueError('Malformed child CSV')
                        writer.writerows(rows)
                        csv_f.flush()
                except Exception as e:
                    issue(f'{hostname}: merge error: {e}')
            try:os.unlink(temp_rows)
            except FileNotFoundError:pass
            print(f'END [{index}/{len(jobs)}] {hostname} '
                  f'elapsed={time.monotonic()-started:.1f}s '
                  f'status={"TIMEOUT" if timed_out else worker.exitcode}',
                  file=sys.stderr,flush=True)

        while True:
            while len(active)<VM_WORKERS:
                try:index,hostname=next(job_iter)
                except StopIteration:break
                temp_rows=str(OUT/f'.rdp_host_{os.getpid()}_{index}.tmp')
                worker=ctx.Process(target=process_host,args=(hostname,ad_sid,temp_rows,shared_ad_cache,shared_ad_lock),name=f'rdp-{hostname}')
                print(f'START [{index}/{len(jobs)}] {hostname}',file=sys.stderr,flush=True)
                worker.start()
                active.append((index,hostname,worker,time.monotonic(),temp_rows))
            if not active:
                break
            time.sleep(0.2)
            for job in active[:]:
                index,hostname,worker,started,temp_rows=job
                if not worker.is_alive():
                    worker.join(0)
                    finalize(job,False)
                    active.remove(job)
                elif time.monotonic()-started>=VM_TIMEOUT:
                    finalize(job,True)
                    active.remove(job)

    print(f'AD shared cache entries: {sum(1 for v in shared_ad_cache.values() if v[0]=="ready")}',
          file=sys.stderr,flush=True)
    cache_manager.shutdown()
    print(f'CSV: {csv_path}\nErrors: {log_path}\nError count (hosts/events): {errors}')
    sys.exit(1 if errors else 0)
PY

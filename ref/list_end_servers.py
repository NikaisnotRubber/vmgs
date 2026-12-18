#!/usr/bin/env python
from hashlib import sha1
from os.path import expanduser
import base64
import sys
import datetime
import hmac
import json
import requests
from force_reconnect import reconn
import urllib3
import os
import time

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
    http_request_payload = dict({
        "request": {
            "cmd": None,
            "args": None
        },
        "kid": None,
        "hmac": None})
    http_request_payload["request"]["cmd"] = cmd
    http_request_payload["request"]["args"] = args
    http_request_payload["kid"] = credential.get_api_key_id()
    http_request_payload["hmac"] = calculate_hash_mac(credential, json.dumps(http_request_payload["request"])).decode()
    return http_request_payload

def calculate_hash_mac(credential, message):
    return base64.b64encode(hmac.new(base64.b64decode(credential.get_secret_key()), message.encode("utf-8"), sha1).digest())

def send_http_request(credential, http_request_payload):
    headers = {"Content-Type": "application/json"}
    payload = json.dumps(http_request_payload).encode("utf-8")
    response = requests.post(credential.get_request_url(), timeout=120, verify=False, headers=headers, data=payload)
    return response

def process_http_response(http_response, http_request_payload, return_http_request_payload):
    http_response.encoding = "utf-8"
    http_response_payload = http_response.json()
    if (http_response.status_code == 200 or http_response.status_code == 201) \
            and http_response_payload.get("status").upper() == "OK":
        if return_http_request_payload:
            return http_response_payload, http_request_payload
        else:
            return http_response_payload
    else:
        raise_an_exception(
            http_status_code=http_response.status_code,
            api_status=http_response_payload.get("status"),
            request_payload=http_request_payload,
            response_message=http_response_payload.get("message"))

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
        return json.dumps(
            {
                "apiKeyId": self.api_key_id,
                "apiSecretKeyBase64": self.secret_key,
                "serviceDomainName": str(self.zcenter_host),
            },
            indent=4,
            sort_keys=True
        )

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

#####################################

def customer_list_endservers(credentials):
    cmd = "$Customer.listEndServers"
    args = {
    }
    return send_and_receive(credentials, cmd, args)

def list_endservers(credentials):
    try:
        response = customer_list_endservers(credentials=credentials)

        for resp in response.get("data", []):
            print(f'endServerId: {resp["endServerId"]} hostname {resp["hostname"]}, privateIp = {resp["privateIp"]}, publicIp = {resp["publicIp"]}')

    except ZenteraException as e:

            print(f"Zentera Exception: {e}")
    except Exception as e:
        print(f"Exception: {e.response_message}")




def main():

    credentials = load_credential_from_file("./credentials.json")

    list_endservers(credentials=credentials)
    input("\nPress Enter to continue...")
    return


if __name__ == '__main__':
    main()

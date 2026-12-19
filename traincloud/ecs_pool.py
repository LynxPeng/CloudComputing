"""Alibaba Cloud pay-as-you-go provider. Only IMDSv2 STS credentials are used."""
import base64
import json
from datetime import datetime, timezone
from decimal import Decimal, ROUND_UP

import requests

HOUR_LIMIT = 2000  # milli-CNY for the whole pool, including system disks
SKU = "ecs.c7a.xlarge"
FALLBACK = "ecs.c8i.xlarge"
TAG = "TrainCloudPool"


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class CloudError(RuntimeError):
    pass


class ECS:
    def __init__(self, config):
        self.cfg = config
        self.sku = SKU
        self.client = None
        self.expires = 0

    def connect(self):
        from aliyunsdkcore.client import AcsClient
        from aliyunsdkcore.auth.credentials import StsTokenCredential

        session = requests.Session()
        session.trust_env = False
        base = "http://100.100.100.200/latest/"
        token = session.put(base + "api/token", timeout=3,
                            headers={"X-aliyun-ecs-metadata-token-ttl-seconds": "60"})
        token.raise_for_status()
        headers = {"X-aliyun-ecs-metadata-token": token.text}
        def get(key):
            response = session.get(base + "meta-data/" + key, headers=headers, timeout=3)
            response.raise_for_status()
            return response.text
        if get("instance-id").strip() != self.cfg["master_id"]:
            raise CloudError("UnexpectedHost")
        auth = json.loads(get("ram/security-credentials/" + self.cfg["role"]))
        sts = StsTokenCredential(auth["AccessKeyId"], auth["AccessKeySecret"], auth["SecurityToken"])
        self.client = AcsClient(region_id=self.cfg["region"], credential=sts, auto_retry=False, timeout=12)
        self.expires = datetime.fromisoformat(auth["Expiration"].replace("Z", "+00:00")).timestamp()

    def call(self, action, **args):
        from aliyunsdkcore.request import CommonRequest
        from aliyunsdkcore.acs_exception.exceptions import ServerException
        if self.expires < datetime.now(timezone.utc).timestamp() + 300:
            self.connect()
        req = CommonRequest()
        req.set_domain("ecs." + self.cfg["region"] + ".aliyuncs.com")
        req.set_protocol_type("https")
        req.set_method("POST")
        req.set_version("2014-05-26")
        req.set_action_name(action)
        req.set_accept_format("json")
        req.add_query_param("RegionId", self.cfg["region"])
        for key, value in args.items():
            req.add_query_param(key, str(value))
        try:
            return json.loads(self.client.do_action_with_exception(req))
        except ServerException as exc:
            # The SDK's formatted exception can contain the signed request / user data.
            raise CloudError(exc.get_error_code()) from None

    def template(self):
        return {"ZoneId": self.cfg["zone"], "InstanceType": self.sku, "ImageId": self.cfg["image"],
                "SystemDisk.Category": "cloud_essd", "SystemDisk.Size": 40, "Amount": 1,
                "InternetMaxBandwidthOut": 0}

    def quote(self):
        price = self.call("DescribePrice", ResourceType="instance", PriceUnit="Hour",
                          **self.template())["PriceInfo"]["Price"]
        details = price["DetailInfos"]["DetailInfo"]
        if price["Currency"] != "CNY" or not any("disk" in x["Resource"].lower() for x in details):
            raise CloudError("IncompletePrice")
        amount = max(Decimal(str(price[key])) for key in ("OriginalPrice", "TradePrice"))
        if not amount.is_finite() or amount <= 0:
            raise CloudError("InvalidPrice")
        return int((amount * 1000).to_integral_value(rounding=ROUND_UP))

    def inventory(self):
        result = self.call("DescribeInstances", PageSize=100, **{
            "Tag.1.Key": TAG, "Tag.1.Value": self.cfg["pool"]})
        rows = result["Instances"]["Instance"]
        if len(rows) != result["TotalCount"]:
            raise CloudError("IncompleteInventory")
        return rows

    def create(self, name, token, userdata, expiry, dry=False):
        data = dict(**self.template(), VSwitchId=self.cfg["switch"], SecurityGroupId=self.cfg["group"],
                    InstanceChargeType="PostPaid", SpotStrategy="NoSpot", InstanceName=name,
                    HostName=name, AutoReleaseTime=utc(expiry), ClientToken=token, IoOptimized="optimized",
                    UserData=base64.b64encode(userdata.encode()).decode(),
                    **{"Tag.1.Key": TAG, "Tag.1.Value": self.cfg["pool"],
                       "Tag.2.Key": "TrainCloudLease", "Tag.2.Value": token,
                       "SystemDisk.DeleteWithInstance": "true"})
        if dry:
            data["DryRun"] = "true"
        return self.call("RunInstances", **data)["InstanceIdSets"]["InstanceIdSet"][0]

    def check(self, row, record):
        tags = {t["TagKey"]: t["TagValue"] for t in row["Tags"]["Tag"]}
        if not (row["InstanceId"] != self.cfg["master_id"] and
                row["InstanceId"] == record["id"] and row["InstanceName"] == record["name"] and
                tags.get(TAG) == self.cfg["pool"] and tags.get("TrainCloudLease") == record["token"] and
                row["InstanceType"] == record["sku"] and row["InstanceChargeType"] == "PostPaid" and
                row.get("SpotStrategy") == "NoSpot" and
                row["VpcAttributes"]["VSwitchId"] == record["switch"] and
                self.cfg["group"] in row["SecurityGroupIds"]["SecurityGroupId"]):
            raise CloudError("OwnershipMismatch")

    def mutate(self, record, expiry=None):
        rows = self.call("DescribeInstances", InstanceIds=json.dumps([record["id"]]))["Instances"]["Instance"]
        if len(rows) != 1:
            raise CloudError("InstanceNotFound")
        self.check(rows[0], record)
        if expiry:
            self.call("ModifyInstanceAutoReleaseTime", InstanceId=record["id"], AutoReleaseTime=utc(expiry))
        else:
            self.call("DeleteInstance", InstanceId=record["id"], Force="true", ForceStop="false")

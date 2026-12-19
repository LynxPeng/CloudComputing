#!/bin/bash
set -eu
umask 077
cache=/var/lib/traincloud
mkdir -p "$cache" /etc/rancher/k3s /var/lib/rancher/k3s/agent/images
cd "$cache"
fetch() {
  curl --retry 5 -fsS --connect-timeout 10 --max-time 300 -o "$1" "http://@MASTER@:18180/$1"
  echo "$2  $1" | sha256sum -c -
}
fetch nfs-client.tar @NFS@
tar xf nfs-client.tar
DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l dpkg -i ./*.deb
fetch k3s @K3S@
install -m755 k3s /usr/local/bin/k3s
fetch core.tar @CORE@
fetch worker.tar @WORKER@
ln core.tar worker.tar /var/lib/rancher/k3s/agent/images/
cat > /etc/rancher/k3s/config.yaml <<'CONF'
server: https://@MASTER@:6443
token: "@TOKEN@"
node-name: "@NAME@"
node-label: ["traincloud.io/pool=@POOL@"]
node-taint: ["traincloud.io/pool=@POOL@:NoSchedule"]
kubelet-arg: ["system-reserved=cpu=350m,memory=650Mi","container-log-max-size=5Mi"]
CONF
cat > /etc/systemd/system/k3s-agent.service <<'UNIT'
[Unit]
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/usr/local/bin/k3s agent
Delegate=yes
KillMode=process
Restart=always
RestartSec=5s
TasksMax=infinity
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now k3s-agent

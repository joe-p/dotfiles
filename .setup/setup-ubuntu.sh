#!/bin/sh

set -eux 

sudo timedatectl set-timezone America/New_York

#########################
# Install apt packages
#########################
export DEBIAN_FRONTEND=noninteractive 
export NEEDRESTART_MODE=a 
export APT_LISTCHANGES_FRONTEND=none

sudo apt-get update
sudo apt-get install -y zsh build-essential libc++-dev libc++abi-dev zlib1g-dev libzstd-dev pkg-config libssl-dev
sudo chsh -s /bin/zsh $USER

#########################
# Install docker
#########################
sudo apt-get remove -y $(dpkg --get-selections docker.io docker-compose docker-compose-v2 docker-doc podman-docker containerd runc | cut -f1)

# Add Docker's official GPG key:
sudo apt-get update
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# Add the repository to Apt sources:
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF

sudo apt-get update

sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

getent group docker >/dev/null || sudo groupadd docker
sudo usermod -aG docker $USER

#########################
# Install tools
#########################
sh ./mise-install.sh
~/.local/bin/mise install

# Initialize submodules (e.g. the pure prompt)
git --git-dir="$HOME/.dotfiles" --work-tree="$HOME" submodule update --init --recursive

#########################
# Configure AppArmor for agy
#########################
sudo tee /etc/apparmor.d/agy <<EOF
abi <abi/4.0>,
include <tunables/global>

profile agy $HOME/.local/share/mise/installs/agy/*/antigravity flags=(unconfined) {
  userns,
}
EOF

sudo apparmor_parser -r /etc/apparmor.d/agy

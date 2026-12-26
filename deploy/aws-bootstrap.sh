#!/usr/bin/env bash
# One-time server setup for Ubuntu 24.04 on EC2 (2 GB of memory or more). Run as the default user:  bash aws-bootstrap.sh
set -euo pipefail

sudo apt-get update
sudo apt-get -y upgrade
sudo apt-get -y install ca-certificates curl fail2ban unattended-upgrades

# Docker (official convenience script) + log rotation so logs never fill the disk
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
sudo mkdir -p /etc/docker
echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' | sudo tee /etc/docker/daemon.json >/dev/null
sudo systemctl restart docker

# 2 GB swap: a safety net on a 2 GB machine (the images are built elsewhere, so this is only for spikes)
if [ ! -f /swapfile ]; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  echo 'vm.swappiness=20' | sudo tee /etc/sysctl.d/99-swap.conf >/dev/null
  sudo sysctl --system >/dev/null
fi

# Automatic security updates and SSH brute-force protection
sudo dpkg-reconfigure -f noninteractive unattended-upgrades
sudo systemctl enable --now fail2ban

mkdir -p "$HOME/codevision"
echo "Done. Log out and back in so the docker group applies, then create ~/codevision/.env"

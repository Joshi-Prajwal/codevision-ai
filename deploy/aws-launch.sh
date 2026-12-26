#!/usr/bin/env bash
# CodeVision.ai - one-shot AWS server launch. Run inside AWS CloudShell.
# Usage:  SSH_CIDR=<your-public-ip>/32 bash aws-launch.sh
# Find your IP at https://checkip.amazonaws.com (run it on your own laptop browser).
set -euo pipefail

REGION="${AWS_REGION:-ap-south-1}"
TYPE="${INSTANCE_TYPE:-t3.small}"  # x86, at least 2 GB of memory
DISK_GB=30
NAME="codevision"
export AWS_DEFAULT_REGION="$REGION"

: "${SSH_CIDR:?Set SSH_CIDR, e.g. SSH_CIDR=1.2.3.4/32 bash aws-launch.sh}"

echo "== Account: $(aws sts get-caller-identity --query Account --output text)  Region: $REGION"

VPC_ID=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
[ "$VPC_ID" != "None" ] || { echo "No default VPC in $REGION"; exit 1; }

# 1) Key pair (private key saved in CloudShell home, download it afterwards)
if aws ec2 describe-key-pairs --key-names codevision-key >/dev/null 2>&1; then
  echo "Key pair codevision-key already exists, reusing (make sure you still have the .pem)"
else
  aws ec2 create-key-pair --key-name codevision-key --key-type ed25519 \
    --query KeyMaterial --output text > ~/codevision-key.pem
  chmod 400 ~/codevision-key.pem
  echo "Saved private key: ~/codevision-key.pem"
fi

# 2) Security group: 22 from your IP, 80/443 from anywhere
SG_ID=$(aws ec2 describe-security-groups --filters Name=group-name,Values=codevision-sg Name=vpc-id,Values="$VPC_ID" \
  --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG_ID" = "None" ]; then
  SG_ID=$(aws ec2 create-security-group --group-name codevision-sg \
    --description "CodeVision web + ssh" --vpc-id "$VPC_ID" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$SG_ID" --ip-permissions \
    "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$SSH_CIDR,Description=ssh}]" \
    "IpProtocol=tcp,FromPort=80,ToPort=80,IpRanges=[{CidrIp=0.0.0.0/0}]" \
    "IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=0.0.0.0/0}]" >/dev/null
fi
echo "Security group: $SG_ID"

# 3) Ubuntu 24.04 AMI (looked up, not hard-coded)
AMI=$(aws ssm get-parameter \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --query Parameter.Value --output text)
echo "AMI: $AMI"

# 4) Launch instance (IMDSv2 required, termination protection on)
INSTANCE_ID=$(aws ec2 run-instances --image-id "$AMI" --instance-type "$TYPE" \
  --key-name codevision-key --security-group-ids "$SG_ID" \
  --block-device-mappings "DeviceName=/dev/sda1,Ebs={VolumeSize=$DISK_GB,VolumeType=gp3,DeleteOnTermination=true}" \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled \
  --disable-api-termination \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME}]" \
  --query 'Instances[0].InstanceId' --output text)
echo "Instance: $INSTANCE_ID (waiting for it to run...)"
aws ec2 wait instance-running --instance-ids "$INSTANCE_ID"

# 5) Elastic IP so the address never changes
ALLOC=$(aws ec2 allocate-address --domain vpc --query AllocationId --output text)
aws ec2 associate-address --instance-id "$INSTANCE_ID" --allocation-id "$ALLOC" >/dev/null
IP=$(aws ec2 describe-addresses --allocation-ids "$ALLOC" --query 'Addresses[0].PublicIp' --output text)

cat <<EOF

================ DONE ================
Server public IP : $IP
Instance ID      : $INSTANCE_ID
SSH user         : ubuntu
Key file         : ~/codevision-key.pem  (CloudShell: Actions > Download file)
Next: point app.<DOMAIN> and api.<DOMAIN> at this address (deploy/AWS-DEPLOY.md, step 3).
EOF

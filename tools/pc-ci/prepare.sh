#!/usr/bin/env bash
# Run from a private directory containing the verified downloads.
set -euo pipefail
umask 077
here=$(dirname "$(realpath "$0")")
tool=${QEMU_IMG:-qemu-img}
if [[ -x usr/bin/qemu-img ]]; then tool=usr/bin/qemu-img; fi
test ! -e base.qcow2
sha256sum --check --strict "$here/checksums"
cp --reflink=auto noble-server-cloudimg-amd64.img building.qcow2
"$tool" resize building.qcow2 30G
cp --reflink=auto runner.tar.gz runner.raw
truncate -s %512 runner.raw
truncate -s 2M seed.raw
mkfs.vfat -n CIDATA seed.raw >/dev/null
printf 'instance-id: stitch-ci-v1\nlocal-hostname: stitch-ci\n' >meta-data
mcopy -i seed.raw -o meta-data ::meta-data
mcopy -i seed.raw -o "$here/user-data" ::user-data
timeout 20m "$here/vm.sh" -drive file=building.qcow2,if=virtio,format=qcow2 \
    -drive file=runner.raw,format=raw,if=virtio,readonly=on \
    -drive file=seed.raw,format=raw,if=virtio,readonly=on -serial file:prepare.log
grep -q '^STITCH_CI_READY' prepare.log
"$tool" check building.qcow2
mv building.qcow2 base.qcow2
chmod 400 base.qcow2

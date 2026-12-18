#!/usr/bin/env bash
set -eu
umask 077
here=$(dirname "$(realpath "$0")")
printf smoke > smoke.raw
truncate -s 512 smoke.raw
timeout 2m "$here/vm.sh" -drive file=base.qcow2,if=virtio,format=qcow2,snapshot=on \
    -drive file=smoke.raw,format=raw,if=virtio,readonly=on -serial file:smoke.log
grep -a 'STITCH_SMOKE_OK' smoke.log

#!/usr/bin/env bash
set -eu
exec qemu-system-x86_64 -machine q35,accel=kvm -cpu host -smp "${STITCH_CPUS:-4}" -m "${STITCH_MIB:-6144}" \
  -nodefaults -no-reboot -display none -monitor none -sandbox on,obsolete=deny,elevateprivileges=deny,resourcecontrol=deny \
  -nic user,model=virtio-net-pci,ipv6=off -device virtio-rng-pci "$@"

#!/bin/sh
# Run from the repository root. Every file is built under a temporary name and
# renamed into place, so a session starting meanwhile never runs half a build.
# The links come first and the client last: a client means a complete build.
set -e
mkdir -p build/shims
for tool in jobbalancer swift cargo go xcodebuild ninja ffmpeg; do
  ln -sf ../jobbalancer "build/shims/$tool.$$"
  mv -f "build/shims/$tool.$$" "build/shims/$tool"
done
if [ "$(uname)" = Darwin ]; then
  cc -O2 native/probe.c -o "build/probe.$$"
  mv -f "build/probe.$$" build/probe
fi
cc -O2 native/client.c -o "build/jobbalancer.$$"
mv -f "build/jobbalancer.$$" build/jobbalancer

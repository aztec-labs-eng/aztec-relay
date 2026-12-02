#!/usr/bin/env bash
"$(git rev-parse --show-toplevel)/bootstrap.sh" init || exit 1
source "$(git rev-parse --show-toplevel)/ci3/source_bootstrap"

image=aztec-relayer

function build {
  echo_header "release-image build"
  (cd .. && denoise "docker build -f release-image/Dockerfile -t $image:$COMMIT_HASH .")
  docker tag $image:$COMMIT_HASH $image:latest
}

function release {
  echo_header "release-image release"
  docker_login
  local repo=${DOCKER_REGISTRY%/}/$image
  docker tag $image:$COMMIT_HASH $repo:${REF_NAME#v}
  do_or_dryrun docker push $repo:${REF_NAME#v}
}

case "$cmd" in
  "")
    build
    ;;
  *)
    default_cmd_handler "$@"
    ;;
esac

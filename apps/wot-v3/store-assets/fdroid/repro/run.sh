#!/bin/bash
# runs inside registry.gitlab.com/fdroid/fdroidserver:buildserver-trixie, mimicking fdroiddata's "fdroid build" job
set -ex
export ANDROID_HOME=/opt/android-sdk
apt-get update -q >/dev/null
source /etc/profile.d/bsenv.sh
sdkmanager "platform-tools" "build-tools;31.0.0" >/dev/null
rm -rf $fdroidserver
git clone --shallow-since=2026-07-13 https://gitlab.com/fdroid/fdroidserver.git $fdroidserver
git -C $fdroidserver checkout -B master a35fdfddd9c66823987a410566a6101186e39c84
git -C $fdroidserver pull origin master --ff-only
export PATH="$fdroidserver:$PATH" PYTHONPATH="$fdroidserver:$fdroidserver/examples" PYTHONUNBUFFERED=true serverwebroot=/tmp
git -C $home_vagrant/gradlew-fdroid pull || true
W=/work
cd $W
for d in logs tmp unsigned build $home_vagrant/.android $home_vagrant/.gradle $home_vagrant/metadata; do mkdir -p $d; chown -R vagrant $d; done
cp metadata/org.reallife.weboftrust.yml $home_vagrant/metadata/
git config --global --add safe.directory '*'
sudo -u vagrant git config --global --add safe.directory '*'
apt-get install -y sudo openjdk-21-jdk-headless >/dev/null
update-alternatives --set java /usr/lib/jvm/java-21-openjdk-amd64/bin/java
chown -R vagrant $home_vagrant $W
cd $home_vagrant
export GRADLE_USER_HOME=$home_vagrant/.gradle
(unset CI; sudo --preserve-env --user vagrant env PATH=$fdroidserver:$(sudo --user vagrant -i printenv PATH) PYTHONPATH=$fdroidserver:$fdroidserver/examples PYTHONUNBUFFERED=true HOME=$home_vagrant \
  fdroid build --verbose --test --refresh-scanner --on-server --no-tarball org.reallife.weboftrust:30401)
ls -la $home_vagrant/unsigned $home_vagrant/tmp 2>/dev/null || true
cp -v $home_vagrant/tmp/*.apk $home_vagrant/unsigned/*.apk $W/ 2>/dev/null || true

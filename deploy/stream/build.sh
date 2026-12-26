#!/bin/sh
# Run from the repository root with a JDK supporting --release 8.
set -eu
src="$PWD/deploy/stream"
dir=${1:-.smoke-results/stream}
mkdir -p "$dir"
cd "$dir"
fetch() {
    test -f "$1" || curl -fLsS --retry 3 "$2" -o "$1"
}
file=flink-1.20.3-bin-scala_2.12.tgz
fetch flink.tgz "https://archive.apache.org/dist/flink/flink-1.20.3/$file"
echo 'a26e9b970d1d390000bf1c5ce41455906f1a05c453538f974d2c63a36242ee922301c27578810bf549c274b3f2ff8d9da97f04eeae6926cfa81fe7e4b96ea203  flink.tgz' | sha512sum -c -
tar xzf flink.tgz
k=flink-sql-connector-kafka-3.3.0-1.20.jar
p=postgresql-42.7.7.jar
repo=https://repo.maven.apache.org/maven2
fetch "$k" "$repo/org/apache/flink/flink-sql-connector-kafka/3.3.0-1.20/$k"
fetch "$p" "$repo/org/postgresql/postgresql/42.7.7/$p"
echo "1086f3eee73d727e234860fcd03adafc0d76f2fc70a25d39c36427693fff749d  $k" | sha256sum -c -
echo "157963d60ae66d607e09466e8c0cdf8087e9cb20d0159899ffca96bca2528460  $p" | sha256sum -c -
cp="flink-1.20.3/lib/*:$k:$p"
classes=$(mktemp -d)
javac --release 8 -encoding UTF-8 -cp "$cp" -d "$classes" "$src"/*.java
java -ea -cp "$cp:$classes" io.traincloud.RulesTest
jar cf traincloud.jar -C "$classes" .

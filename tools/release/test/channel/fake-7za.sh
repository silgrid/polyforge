#!/bin/sh
for last; do case $last in -o*) to=${last#-o} ;; esac; done
tar -xf "$last" -C "$to"

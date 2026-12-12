#!/bin/bash
# Double-click in Finder to start StrixCharts in a Terminal window (the same as running start.sh).
cd "$(dirname "$0")" && exec bash ./start.sh "$@"

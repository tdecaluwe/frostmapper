#!/usr/bin/env python3
"""Shared: presets.js options mapped to the native CLI option names."""
import os, sys
import common as C

CAMEL = {'tuneScreen': 'tune_screen', 'keepRatio': 'keep_ratio', 'alphaQuality': 'alpha_quality'}
def preset(provider):
  import subprocess, json
  js = f"import {{PRESETS}} from '{C.ROOT}/tools/avif-encoder/src/presets.js'; console.log(JSON.stringify(PRESETS['{provider}']))"
  o = json.loads(subprocess.run(['node', '--input-type=module', '-e', js], capture_output=True, text=True, check=True).stdout)
  o['keepRatio'] = 0
  return {CAMEL.get(k, k): v for k, v in o.items()}


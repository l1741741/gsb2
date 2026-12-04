#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""支持 ``python3 -m alpha_match`` 调用。"""

import sys

from .alpha_match import main

if __name__ == "__main__":
    sys.exit(main())

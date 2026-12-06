"""Entry points: ``python -m xover`` and the ``xover`` console script."""

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())

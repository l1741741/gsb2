PYTHON ?= python3

.PHONY: help samples test verify demo clean

help:
	@echo "make samples  生成 samples/ 下的小型位深样本"
	@echo "make test     运行全部 unittest（无需第三方依赖）"
	@echo "make verify   生成样本并运行端到端四项核验"
	@echo "make demo     用示例清单切到 ./output"
	@echo "make clean    删除运行产物与缓存"

samples:
	$(PYTHON) scripts/make_samples.py

test:
	$(PYTHON) -m unittest discover -s tests -v

verify: samples
	$(PYTHON) scripts/verify.py

demo: samples
	$(PYTHON) -m wavcut samples/manifest.example.csv --outdir output --overwrite

clean:
	rm -rf output wavcut_output
	find . -type d -name __pycache__ -not -path './.git/*' -exec rm -rf {} +
	rm -rf .pytest_cache

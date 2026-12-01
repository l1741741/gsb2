PYTHON ?= python3
export PYTHONPATH := $(CURDIR)

.PHONY: help demo test fixture clean probe

help:
	@echo "make demo     一键端到端演示 (生成测试片 + 接触表 + 校验)"
	@echo "make test     运行全部单元/集成测试 (需要本机 ffmpeg)"
	@echo "make fixture  只生成带帧编号的测试片到 work/fixture"
	@echo "make clean    删除 work/ 运行期产物"

demo:
	bash tools/demo.sh

test:
	$(PYTHON) -m unittest discover -s tests -v

fixture:
	$(PYTHON) -m contact_sheet fixture --outdir work/fixture

clean:
	rm -rf work

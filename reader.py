"""Batch lookup façade used by the tenant reconciliation worker."""
class BatchReader:
    def __init__(self, store):
        self.store = store
        self.cache = {}

    def read(self, keys, *, snapshot=None):
        for key in keys:
            if key not in self.cache:
                self.cache[key] = self.store.get(key, snapshot)
        return [self.cache[key] for key in keys]

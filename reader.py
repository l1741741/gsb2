"""Batch lookup façade used by the tenant reconciliation worker."""
class BatchReader:
    def __init__(self, store):
        self.store = store

    def read(self, keys, *, snapshot=None):
        fetched = {}
        results = []
        for key in keys:
            if key not in fetched:
                fetched[key] = self.store.get(key, snapshot)
            results.append(fetched[key])
        return results

import importlib.abc
import importlib.util
import sys


def _patch(module):
    import gevent

    runner = module.Runner
    original_stop = runner.stop_js

    def stop_js(self):
        previous = getattr(self, "_telebezel_js", None)
        original_stop(self)
        if previous is not None:
            previous.join(timeout=5)
            self._telebezel_js = None

    def start_js(self, pbw):
        self.stop_js()
        if pbw.src is None:
            return
        self.running_uuid = pbw.uuid
        self.js = module.javascript.runtime.JSRuntime(self.pebble, pbw, self, persist_dir=self.persist_dir,
                                                      block_private_addresses=self.block_private_addresses)
        self.js.log_output = lambda message: self.log_output(message)
        self.js.open_config_page = lambda url, callback: self.open_config_page(url, callback)
        self._telebezel_js = gevent.spawn(self.js.run, pbw.src)

    runner.stop_js = stop_js
    runner.start_js = start_js


class _Finder(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if name != "pypkjs.runner":
            return None
        sys.meta_path.remove(self)
        spec = importlib.util.find_spec(name)
        if spec is None or spec.loader is None:
            return spec
        execute = spec.loader.exec_module

        def exec_module(module):
            execute(module)
            _patch(module)

        spec.loader.exec_module = exec_module
        return spec


sys.meta_path.insert(0, _Finder())

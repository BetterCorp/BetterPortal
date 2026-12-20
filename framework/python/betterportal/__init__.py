"""BetterPortal runtime for Python."""
from .permissions import permission
from .contracts import contract, export, parse

__all__ = ["permission", "contract", "export", "parse"]

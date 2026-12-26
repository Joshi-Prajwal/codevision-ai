"""The base of every request body: a field nobody defined is refused, not ignored (no mass assignment by accident)."""

from pydantic import BaseModel, ConfigDict


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")

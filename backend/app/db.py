from collections.abc import AsyncIterator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import settings

# Bounded on purpose: a flood of requests waits a little and fails, it doesn't pile up connections, and no query runs forever.
engine = create_async_engine(
    settings.database_url, pool_pre_ping=True, pool_size=10, max_overflow=20, pool_timeout=10,
    connect_args={"timeout": 10, "command_timeout": 120, "server_settings": {"statement_timeout": "120000", "idle_in_transaction_session_timeout": "300000"}},
)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False)


async def get_db() -> AsyncIterator[AsyncSession]:
    async with SessionLocal() as db:
        yield db

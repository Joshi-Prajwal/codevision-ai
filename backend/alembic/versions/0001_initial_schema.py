"""initial schema

Revision ID: 0001
Revises: 
Create Date: 2026-09-28 00:31:35.072207

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '0001'
down_revision: Union[str, Sequence[str], None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    
    op.create_table('users',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('email', sa.Text(), nullable=True),
    sa.Column('avatar_url', sa.Text(), nullable=True),
    sa.Column('provider', sa.Enum('github', 'google', name='auth_provider', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('provider_user_id', sa.Text(), nullable=False),
    sa.Column('github_login', sa.Text(), nullable=True),
    sa.Column('github_token_encrypted', sa.LargeBinary(), nullable=True),
    sa.Column('onboarded', sa.Boolean(), server_default='false', nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('last_login_at', sa.DateTime(timezone=True), nullable=True),
    sa.CheckConstraint("provider IN ('github', 'google')", name=op.f('ck_users_auth_provider')),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_users')),
    sa.UniqueConstraint('provider', 'provider_user_id', name=op.f('uq_users_provider_provider_user_id'))
    )
    op.create_index(op.f('ix_users_email'), 'users', ['email'], unique=False)
    op.create_table('repositories',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('source', sa.Enum('own', 'pasted', name='repo_source', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('provider', sa.Enum('github', name='repo_provider', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('owner', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('url', sa.Text(), nullable=False),
    sa.Column('default_branch', sa.Text(), nullable=False),
    sa.Column('is_private', sa.Boolean(), nullable=False),
    sa.Column('language', sa.Text(), nullable=True),
    sa.Column('size_kb', sa.Integer(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("provider IN ('github')", name=op.f('ck_repositories_repo_provider')),
    sa.CheckConstraint("source IN ('own', 'pasted')", name=op.f('ck_repositories_repo_source')),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_repositories_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_repositories')),
    sa.UniqueConstraint('user_id', 'url', name=op.f('uq_repositories_user_id_url'))
    )
    op.create_index(op.f('ix_repositories_user_id'), 'repositories', ['user_id'], unique=False)
    op.create_table('sessions',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_sessions_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_sessions'))
    )
    op.create_index(op.f('ix_sessions_user_id'), 'sessions', ['user_id'], unique=False)
    op.create_table('scan_jobs',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('repository_id', sa.UUID(), nullable=False),
    sa.Column('user_id', sa.UUID(), nullable=False),
    sa.Column('branch', sa.Text(), nullable=False),
    sa.Column('commit_sha', sa.Text(), nullable=True),
    sa.Column('status', sa.Enum('queued', 'cloning', 'reviewing', 'security', 'validating', 'done', 'failed', 'cancelled', name='scan_status', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('queue_position', sa.Integer(), nullable=True),
    sa.Column('engines', postgresql.ARRAY(sa.Text()), nullable=False),
    sa.Column('engine_versions', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('queued_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('started_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('finished_at', sa.DateTime(timezone=True), nullable=True),
    sa.CheckConstraint("status IN ('queued', 'cloning', 'reviewing', 'security', 'validating', 'done', 'failed', 'cancelled')", name=op.f('ck_scan_jobs_scan_status')),
    sa.ForeignKeyConstraint(['repository_id'], ['repositories.id'], name=op.f('fk_scan_jobs_repository_id_repositories'), ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], name=op.f('fk_scan_jobs_user_id_users'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_scan_jobs'))
    )
    op.create_index(op.f('ix_scan_jobs_repository_id'), 'scan_jobs', ['repository_id'], unique=False)
    op.create_index(op.f('ix_scan_jobs_user_id'), 'scan_jobs', ['user_id'], unique=False)
    op.create_index('ix_scan_jobs_user_id_status', 'scan_jobs', ['user_id', 'status'], unique=False)
    op.create_table('findings',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('scan_job_id', sa.UUID(), nullable=False),
    sa.Column('engine', sa.Enum('review', 'security', name='finding_engine', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('category', sa.Text(), nullable=False),
    sa.Column('rule_id', sa.Text(), nullable=True),
    sa.Column('cwe', sa.Text(), nullable=True),
    sa.Column('owasp', sa.Text(), nullable=True),
    sa.Column('severity', sa.Enum('critical', 'high', 'medium', 'low', 'info', name='severity', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('evidence_tier', sa.Enum('deterministic', 'ai_suggestion', 'validated', name='evidence_tier', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('title', sa.Text(), nullable=False),
    sa.Column('message', sa.Text(), nullable=False),
    sa.Column('file_path', sa.Text(), nullable=False),
    sa.Column('start_line', sa.Integer(), nullable=False),
    sa.Column('end_line', sa.Integer(), nullable=False),
    sa.Column('start_col', sa.Integer(), nullable=False),
    sa.Column('end_col', sa.Integer(), nullable=False),
    sa.Column('code_snippet', sa.Text(), nullable=True),
    sa.Column('status', sa.Enum('open', 'fixed', 'dismissed', name='finding_status', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('raw', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("engine IN ('review', 'security')", name=op.f('ck_findings_finding_engine')),
    sa.CheckConstraint("evidence_tier IN ('deterministic', 'ai_suggestion', 'validated')", name=op.f('ck_findings_evidence_tier')),
    sa.CheckConstraint("severity IN ('critical', 'high', 'medium', 'low', 'info')", name=op.f('ck_findings_severity')),
    sa.CheckConstraint("status IN ('open', 'fixed', 'dismissed')", name=op.f('ck_findings_finding_status')),
    sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_findings_scan_job_id_scan_jobs'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_findings'))
    )
    op.create_index(op.f('ix_findings_scan_job_id'), 'findings', ['scan_job_id'], unique=False)
    op.create_index('ix_findings_scan_job_id_severity', 'findings', ['scan_job_id', 'severity'], unique=False)
    op.create_table('reports',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('scan_job_id', sa.UUID(), nullable=False),
    sa.Column('kind', sa.Enum('security', 'final', name='report_kind', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('summary', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("kind IN ('security', 'final')", name=op.f('ck_reports_report_kind')),
    sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_reports_scan_job_id_scan_jobs'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_reports')),
    sa.UniqueConstraint('scan_job_id', 'kind', name=op.f('uq_reports_scan_job_id_kind'))
    )
    op.create_table('scan_cache',
    sa.Column('repo_url', sa.Text(), nullable=False),
    sa.Column('commit_sha', sa.Text(), nullable=False),
    sa.Column('engine_versions_hash', sa.Text(), nullable=False),
    sa.Column('scan_job_id', sa.UUID(), nullable=False),
    sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_scan_cache_scan_job_id_scan_jobs'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('repo_url', 'commit_sha', 'engine_versions_hash', name=op.f('pk_scan_cache'))
    )
    op.create_index(op.f('ix_scan_cache_scan_job_id'), 'scan_cache', ['scan_job_id'], unique=False)
    op.create_table('scan_logs',
    sa.Column('id', sa.BigInteger(), autoincrement=True, nullable=False),
    sa.Column('scan_job_id', sa.UUID(), nullable=False),
    sa.Column('channel', sa.Enum('review', 'security', 'agents', 'system', name='log_channel', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('level', sa.Enum('info', 'warn', 'error', name='log_level', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('message', sa.Text(), nullable=False),
    sa.Column('ts', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("channel IN ('review', 'security', 'agents', 'system')", name=op.f('ck_scan_logs_log_channel')),
    sa.CheckConstraint("level IN ('info', 'warn', 'error')", name=op.f('ck_scan_logs_log_level')),
    sa.ForeignKeyConstraint(['scan_job_id'], ['scan_jobs.id'], name=op.f('fk_scan_logs_scan_job_id_scan_jobs'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_scan_logs'))
    )
    op.create_index('ix_scan_logs_scan_job_id_id', 'scan_logs', ['scan_job_id', 'id'], unique=False)
    op.create_table('ai_explanations',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('finding_id', sa.UUID(), nullable=False),
    sa.Column('what', sa.Text(), nullable=False),
    sa.Column('why', sa.Text(), nullable=False),
    sa.Column('impact', sa.Text(), nullable=False),
    sa.Column('how_to_fix', sa.Text(), nullable=False),
    sa.Column('engine_version', sa.Text(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.ForeignKeyConstraint(['finding_id'], ['findings.id'], name=op.f('fk_ai_explanations_finding_id_findings'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_ai_explanations'))
    )
    op.create_index(op.f('ix_ai_explanations_finding_id'), 'ai_explanations', ['finding_id'], unique=False)
    op.create_table('fix_suggestions',
    sa.Column('id', sa.UUID(), nullable=False),
    sa.Column('finding_id', sa.UUID(), nullable=False),
    sa.Column('file_path', sa.Text(), nullable=False),
    sa.Column('diff', sa.Text(), nullable=False),
    sa.Column('status', sa.Enum('proposed', 'approved', 'rejected', 'superseded', name='fix_status', native_enum=False, create_constraint=False, length=32), nullable=False),
    sa.Column('decided_by', sa.UUID(), nullable=True),
    sa.Column('decided_at', sa.DateTime(timezone=True), nullable=True),
    sa.Column('applied_ref', sa.Text(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
    sa.CheckConstraint("status IN ('proposed', 'approved', 'rejected', 'superseded')", name=op.f('ck_fix_suggestions_fix_status')),
    sa.ForeignKeyConstraint(['decided_by'], ['users.id'], name=op.f('fk_fix_suggestions_decided_by_users'), ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['finding_id'], ['findings.id'], name=op.f('fk_fix_suggestions_finding_id_findings'), ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id', name=op.f('pk_fix_suggestions'))
    )
    op.create_index(op.f('ix_fix_suggestions_decided_by'), 'fix_suggestions', ['decided_by'], unique=False)
    op.create_index(op.f('ix_fix_suggestions_finding_id'), 'fix_suggestions', ['finding_id'], unique=False)
    


def downgrade() -> None:
    """Downgrade schema."""
    
    op.drop_index(op.f('ix_fix_suggestions_finding_id'), table_name='fix_suggestions')
    op.drop_index(op.f('ix_fix_suggestions_decided_by'), table_name='fix_suggestions')
    op.drop_table('fix_suggestions')
    op.drop_index(op.f('ix_ai_explanations_finding_id'), table_name='ai_explanations')
    op.drop_table('ai_explanations')
    op.drop_index('ix_scan_logs_scan_job_id_id', table_name='scan_logs')
    op.drop_table('scan_logs')
    op.drop_index(op.f('ix_scan_cache_scan_job_id'), table_name='scan_cache')
    op.drop_table('scan_cache')
    op.drop_table('reports')
    op.drop_index('ix_findings_scan_job_id_severity', table_name='findings')
    op.drop_index(op.f('ix_findings_scan_job_id'), table_name='findings')
    op.drop_table('findings')
    op.drop_index('ix_scan_jobs_user_id_status', table_name='scan_jobs')
    op.drop_index(op.f('ix_scan_jobs_user_id'), table_name='scan_jobs')
    op.drop_index(op.f('ix_scan_jobs_repository_id'), table_name='scan_jobs')
    op.drop_table('scan_jobs')
    op.drop_index(op.f('ix_sessions_user_id'), table_name='sessions')
    op.drop_table('sessions')
    op.drop_index(op.f('ix_repositories_user_id'), table_name='repositories')
    op.drop_table('repositories')
    op.drop_index(op.f('ix_users_email'), table_name='users')
    op.drop_table('users')
    

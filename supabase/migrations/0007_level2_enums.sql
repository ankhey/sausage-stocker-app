-- 0007_level2_enums.sql   (LEVEL 2)
-- New enum values only. Postgres cannot USE a new enum value in the same transaction that adds it,
-- so this file must be applied on its own, BEFORE 0008. (Supabase CLI does this automatically; in the
-- SQL editor, run each file separately.)

alter type member_role         add value if not exists 'inventory_operator';
alter type member_role         add value if not exists 'sales_operator';

alter type movement_type       add value if not exists 'transfer';
alter type movement_type       add value if not exists 'quarantine';
alter type movement_type       add value if not exists 'release';
alter type movement_type       add value if not exists 'supplier_return';
alter type movement_type       add value if not exists 'expiry_disposal';

alter type batch_safety_status add value if not exists 'recalled';

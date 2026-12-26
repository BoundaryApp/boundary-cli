# Clear Failed Deployments Command

The `clear-failed` command allows you to remove failed deployments from the database, along with their associated DNS records and monitoring logs.

## Usage

```bash
boundary-cli clear-failed [options]
```

## Options

- `-f, --force` - Skip confirmation prompt
- `--dry-run` - Show what would be cleared without actually clearing
- `--project <project>` - Clear failed deployments for specific project only
- `--provider <provider>` - Clear failed deployments for specific provider only
- `--older-than <days>` - Clear failed deployments older than specified days
- `-h, --help` - Display help for command

## Examples

### Clear all failed deployments
```bash
boundary-cli clear-failed
```

### Clear failed deployments for a specific project
```bash
boundary-cli clear-failed --project atlas
```

### Clear failed deployments for a specific provider
```bash
boundary-cli clear-failed --provider vultr
```

### Clear failed deployments older than 7 days
```bash
boundary-cli clear-failed --older-than 7
```

### Clear failed deployments for a specific project and provider
```bash
boundary-cli clear-failed --project atlas --provider vultr
```

### Dry run to see what would be cleared
```bash
boundary-cli clear-failed --dry-run
```

### Force clear without confirmation
```bash
boundary-cli clear-failed --force
```

## What gets cleared

When you run this command, it will:

1. **Find failed deployments** - Identifies all deployments with status "failed"
2. **Clear related DNS records** - Removes any DNS records associated with the failed deployments
3. **Clear monitoring logs** - Removes any monitoring logs associated with the failed deployments
4. **Clear deployments** - Finally removes the failed deployment records themselves

## Safety features

- **Confirmation prompt** - By default, you'll be asked to confirm before clearing
- **Dry run mode** - Use `--dry-run` to see what would be cleared without actually doing it
- **Detailed output** - Shows exactly what will be cleared before proceeding
- **Logging** - All operations are logged for audit purposes

## Database impact

This command performs cascading deletes to maintain referential integrity:

- DNS records with `deployment_id` matching failed deployments
- Monitoring logs with `deployment_id` matching failed deployments
- Failed deployment records themselves

## Use cases

- **Clean up after failed deployments** - Remove failed deployment records that are no longer needed
- **Free up database space** - Clear old failed deployments to reduce database size
- **Maintain clean state** - Keep only successful and active deployments in the database
- **Troubleshooting** - Clear failed deployments before retrying to avoid confusion

## Notes

- This command only affects deployments with status "failed"
- Successful deployments, pending deployments, and other statuses are not affected
- The operation is irreversible - use `--dry-run` first if you're unsure
- All operations are logged for audit purposes 
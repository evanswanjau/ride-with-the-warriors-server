#!/bin/bash
set -e  # stop on the first failure (e.g. a failed migration)
echo "🚀 Starting deployment..."

# Pull latest changes
echo "📥 Pulling latest changes from git..."
git pull

# Install dependencies
echo "📦 Installing dependencies..."
npm install

# Apply database migrations (never `db push --accept-data-loss` on production:
# it can drop columns and data). See docs/ACCOUNTS_ROLLOUT.md for the one-time baseline step.
echo "🗄️ Applying database migrations..."
npx prisma migrate deploy

# Build the project
echo "🏗️ Building the project..."
npm run build

# Reload the PM2 process
echo "🔄 Reloading PM2 process..."
# By name, never by number: another app on this machine may be number 0. Settings: ecosystem.config.cjs.
pm2 startOrReload ecosystem.config.cjs --update-env

echo "✅ Deployment complete!"

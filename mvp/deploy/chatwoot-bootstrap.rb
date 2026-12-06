# Chatwoot v4.20.3: bundle exec rails runner /app/chatwoot-bootstrap.rb
# Reads CW_ADMIN_PASSWORD, optional CW_ADMIN_EMAIL, CHATWOOT_WEBHOOK_SECRET,
# CHATWOOT_WEBHOOK_URL and BOOTSTRAP_OUTPUT. Never prints credentials.
# Output JSON contains env-name keys ready for the application env file.
require 'fileutils'
require 'tempfile'
require 'uri'

password = ENV.fetch('CW_ADMIN_PASSWORD')
raise 'CW_ADMIN_PASSWORD must contain at least 12 characters' if password.length < 12

email = ENV.fetch('CW_ADMIN_EMAIL', 'support@essedon.ru').downcase
output = ENV.fetch('BOOTSTRAP_OUTPUT', '/app/storage/bootstrap.json')
raise 'BOOTSTRAP_OUTPUT must be an absolute path' unless output.start_with?('/')

webhook_url = ENV.fetch('CHATWOOT_WEBHOOK_URL', 'https://ai-support.essedon.ru/hooks/chatwoot')
webhook_uri = URI.parse(webhook_url)
unless webhook_uri.is_a?(URI::HTTPS) && webhook_uri.host && webhook_uri.userinfo.nil? && webhook_uri.fragment.nil?
  raise 'CHATWOOT_WEBHOOK_URL must be an HTTPS URL without userinfo or fragment'
end
secret = ENV['CHATWOOT_WEBHOOK_SECRET'].presence
raise 'CHATWOOT_WEBHOOK_SECRET must contain at least 24 characters' if secret && secret.length < 24

# These callback changes exist only in this short-lived rails runner process.
# Account/AccountUser dispatch creation events to asynchronous listeners; skip
# those notifications while keeping their other model callbacks intact.
Account.skip_callback(:commit, :after, :notify_creation)
AccountUser.skip_callback(:commit, :after, :notify_creation)
ActionMailer::Base.perform_deliveries = false
# A queued mail would run in Sidekiq with a different process configuration.
# Abort mail enqueue too, rather than only disabling immediate SMTP delivery.
ActionMailer::MailDeliveryJob.before_enqueue { throw(:abort) }
ActiveRecord::Base.logger = nil

result = nil
ActiveRecord::Base.transaction do
  # Serialize repeat bootstrap runs without changing normal application writes.
  ActiveRecord::Base.connection.execute("SELECT pg_advisory_xact_lock(584732910)")
  account = Account.find_or_initialize_by(name: 'ESSE Support')
  account.locale = 'ru'
  account.save!

  user = User.find_or_initialize_by(email: email)
  user.name = 'Поддержка ESSE' if user.name.blank?
  user.password = password
  user.password_confirmation = password
  user.skip_confirmation!
  user.skip_confirmation_notification!
  user.skip_reconfirmation!
  user.skip_password_change_notification! if user.respond_to?(:skip_password_change_notification!)
  user.save!

  membership = AccountUser.find_or_initialize_by(account: account, user: user)
  membership.role = :administrator
  membership.save!

  inbox = account.inboxes.find_by(name: 'Поддержка ЭССЕ') || account.inboxes.find_by(name: 'ESSE Website')
  if inbox
    raise 'Existing ESSE Website inbox is not a WebWidget' unless inbox.channel.is_a?(Channel::WebWidget)
    channel = inbox.channel
  else
    channel = Channel::WebWidget.new(account: account, website_url: 'https://ai-support.essedon.ru', widget_color: '#111111')
    channel.save!
    inbox = account.inboxes.create!(name: 'ESSE Website', channel: channel)
  end
  # Do not request email continuity: this stand must not send email to contacts.
  channel.update!(website_url: 'https://ai-support.essedon.ru', widget_color: '#111111', continuity_via_email: false,
                  welcome_title: 'Помощник ЭССЕ', welcome_tagline: 'Поможем с билетами и оплатой')
  inbox.update!(name: 'Поддержка ЭССЕ', enable_auto_assignment: false, greeting_enabled: false,
                enable_email_collect: false, csat_survey_enabled: false)
  InboxMember.find_or_create_by!(inbox: inbox, user: user)

  bot = AgentBot.find_by(account: account, name: 'Помощник ЭССЕ') || AgentBot.find_by(account: account, name: 'ESSE Support Bot') || AgentBot.new(account: account)
  bot.name = 'Помощник ЭССЕ'
  bot.outgoing_url = webhook_url
  bot.bot_type = :webhook
  bot.secret = secret if secret
  bot.save! # WebhookSecretable generates a secret on initial creation.
  bot.reload
  raise 'AgentBot secret was not generated' if bot.secret.blank?

  assignment = AgentBotInbox.find_or_initialize_by(inbox: inbox)
  assignment.agent_bot = bot
  assignment.status = :active
  assignment.save!

  # AccessTokenable creates tokens after initial creation. Repair only a missing
  # association; a repeat bootstrap must retain the existing token and secret.
  bot.create_access_token unless bot.access_token
  user.create_access_token unless user.access_token

  result = {
    'CHATWOOT_ACCOUNT_ID' => account.id,
    'CHATWOOT_INBOX_ID' => inbox.id,
    'CHATWOOT_BOT_ID' => bot.id,
    'CHATWOOT_BOT_TOKEN' => bot.access_token.token,
    'CHATWOOT_WEBHOOK_SECRET' => bot.secret,
    'CHATWOOT_WEBSITE_TOKEN' => channel.website_token,
    'CHATWOOT_ADMIN_TOKEN' => user.access_token.token,
    'CHATWOOT_ADMIN_EMAIL' => email
  }
end

# The image's first-start task sets this Redis flag. The equivalent onboarding
# is complete above; leaving the flag would hide the login behind setup.
::Redis::Alfred.delete(::Redis::Alfred::CHATWOOT_INSTALLATION_ONBOARDING)

# Atomically replace only the requested output; no plaintext goes to stdout.
FileUtils.mkdir_p(File.dirname(output), mode: 0o700)
Tempfile.create(['chatwoot-bootstrap-', '.json'], File.dirname(output)) do |file|
  file.chmod(0o600)
  file.write(JSON.pretty_generate(result))
  file.write("\n")
  file.flush
  file.fsync
  File.rename(file.path, output)
end
File.chmod(0o600, output)
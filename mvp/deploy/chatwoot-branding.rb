# Apply only appearance settings; never re-run bootstrap to change branding.
# docker compose ... exec -T rails bundle exec rails runner /app/chatwoot-branding.rb
ActiveRecord::Base.transaction do
  inbox = Inbox.find_by!(name: 'Поддержка ЭССЕ')
  raise 'Expected a website inbox' unless inbox.channel.is_a?(Channel::WebWidget)
  inbox.channel.update!(widget_color: '#111111')
  {
    'INSTALLATION_NAME' => 'ЭССЕ · Поддержка',
    'LOGO' => '/brand/esse-logo-dark.svg',
    'LOGO_DARK' => '/brand/esse-logo.svg',
    'LOGO_THUMBNAIL' => '/brand/esse-icon.svg'
  }.each do |name, value|
    config = InstallationConfig.find_or_initialize_by(name: name)
    config.value = value
    config.save!
  end
end
GlobalConfig.clear_cache
puts 'ESSE branding applied'
package art.treasuregrove.lolicode.mobile.protocol

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID

internal interface DeviceLoginSigner {
    val publicKey: String
    fun sign(transcript: String): String
}

private const val LOGIN_KEY_PREFIX = "lolicode.remote-device.login."

internal fun validDeviceLoginAlias(alias: String) =
    alias.startsWith(LOGIN_KEY_PREFIX) && validDeviceId(alias.removePrefix(LOGIN_KEY_PREFIX))

/** The asymmetric key stays in AndroidKeyStore. Saved account data contains only its alias. */
internal class DeviceLoginKey private constructor(val alias: String, private val entry: KeyStore.PrivateKeyEntry) : DeviceLoginSigner {
    override val publicKey get() = encodeBase64(entry.certificate.publicKey.encoded)

    override fun sign(transcript: String): String = Signature.getInstance("SHA256withECDSA").run {
        initSign(entry.privateKey)
        update(transcript.toByteArray(Charsets.US_ASCII))
        encodeBase64(sign())
    }

    companion object {
        fun create(): DeviceLoginKey {
            val alias = "$LOGIN_KEY_PREFIX${UUID.randomUUID()}"
            try {
                val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                generator.initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .build())
                generator.generateKeyPair()
                return requireNotNull(open(alias)) { "无法读取设备登录密钥" }
            } catch (failure: Exception) {
                runCatching { delete(alias) }
                throw failure
            }
        }

        fun open(alias: String): DeviceLoginKey? {
            require(validDeviceLoginAlias(alias)) { "设备登录密钥标识无效" }
            val entry = keyStore().getEntry(alias, null) as? KeyStore.PrivateKeyEntry ?: return null
            return DeviceLoginKey(alias, entry)
        }

        fun delete(alias: String) {
            require(validDeviceLoginAlias(alias)) { "设备登录密钥标识无效" }
            keyStore().deleteEntry(alias)
        }

        private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    }
}

// Copyright (c) 2026 NoHungryPets
// NoHungryPets - Firebase Messaging

// Import Firebase from auth.js where it's already initialized
// We'll use the existing db and auth instances

// Messaging functions

/**
 * Get or create a conversation between two users
 * @param {string} userId1 - First user ID
 * @param {string} userId2 - Second user ID
 * @param {string|null} listingId - Optional related listing ID
 * @param {string|null} listingName - Optional related listing name
 * @returns {Promise<string>} Conversation ID
 */
async function getOrCreateConversation(userId1, userId2, listingId = null, listingName = null) {
  const [smallerId, largerId] = [userId1, userId2].sort();
  const conversationId = `${smallerId}_${largerId}`;
  const ref = db.collection('conversations').doc(conversationId);

  try {
    const snap = await ref.get();
    if (!snap.exists) {
      await ref.set({
        participants: [userId1, userId2],
        lastMessage: '',
        lastUpdated: firebase.firestore.FieldValue.serverTimestamp(),
        unreadCount: {
          [userId1]: 0,
          [userId2]: 0
        },
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        relatedListingId: listingId || null,
        relatedListingName: listingName || null
      });
    } else if (listingId) {
      // Existing conversation (one per pair of members): point it at the
      // listing it's now about, but never reset unread counts or the last
      // message - doing so used to wipe the other person's unread messages,
      // so they were never notified about them.
      await ref.update({
        relatedListingId: listingId,
        relatedListingName: listingName || null
      });
    }

    return conversationId;
  } catch (error) {
    console.error('Error getting/creating conversation:', error);
    throw error;
  }
}

/**
 * Send a message in a conversation
 * @param {string} conversationId - Conversation ID
 * @param {string} senderId - Sender's user ID
 * @param {string} text - Message text
 * @returns {Promise<void>}
 */
async function sendMessage(conversationId, senderId, text) {
  if (!text.trim()) {
    throw new Error('Message cannot be empty');
  }

  try {
    const convRef = db.collection('conversations').doc(conversationId);
    const convSnap = await convRef.get();
    if (!convSnap.exists) {
      throw new Error('Conversation not found');
    }
    const participants = convSnap.data().participants || [];
    const otherParticipantId = participants.find(id => id !== senderId);

    // One atomic write: the message, the conversation summary and the
    // recipient's unread count all land together. Previously these were three
    // separate writes with a read-modify-write of the whole unreadCount map,
    // so two messages close together could lose an increment, and the email
    // notifier could see the new message before its unread count was set.
    const batch = db.batch();
    batch.set(convRef.collection('messages').doc(), {
      senderId: senderId,
      text: text.trim(),
      timestamp: firebase.firestore.FieldValue.serverTimestamp(),
      read: false
    });
    const update = {
      lastMessage: text.trim(),
      lastSenderId: senderId,
      lastUpdated: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (otherParticipantId) {
      update[`unreadCount.${otherParticipantId}`] = firebase.firestore.FieldValue.increment(1);
    }
    batch.update(convRef, update);
    await batch.commit();
  } catch (error) {
    console.error('Error sending message:', error);
    throw error;
  }
}

/**
 * Subscribe to conversations for a user
 * @param {string} userId - User ID
 * @param {Function} callback - Callback function with conversation data
 * @returns {Function} Unsubscribe function
 */
function subscribeToConversations(userId, callback) {
  return db.collection('conversations')
    .where('participants', 'array-contains', userId)
    .orderBy('lastUpdated', 'desc')
    .onSnapshot(snapshot => {
      const conversations = [];
      snapshot.forEach(doc => {
        conversations.push({
          id: doc.id,
          ...doc.data()
        });
      });
      callback(conversations);
    });
}

/**
 * Subscribe to messages in a conversation
 * @param {string} conversationId - Conversation ID
 * @param {Function} callback - Callback function with message data
 * @returns {Function} Unsubscribe function
 */
function subscribeToMessages(conversationId, callback) {
  return db.collection('conversations')
    .doc(conversationId)
    .collection('messages')
    .orderBy('timestamp', 'asc')
    .onSnapshot(snapshot => {
      const messages = [];
      snapshot.forEach(doc => {
        messages.push({
          id: doc.id,
          ...doc.data()
        });
      });
      callback(messages);
    });
}

/**
 * Mark messages as read in a conversation
 * @param {string} conversationId - Conversation ID
 * @param {string} userId - User ID marking as read
 * @returns {Promise<void>}
 */
async function markMessagesAsRead(conversationId, userId) {
  try {
    // Reset unread count for this user
    await db.collection('conversations').doc(conversationId).update({
      [`unreadCount.${userId}`]: 0
    });

    // Optionally, mark individual messages as read
    // This could be done by updating a read flag on messages
    // For simplicity, we're just managing the unread count
  } catch (error) {
    console.error('Error marking messages as read:', error);
    throw error;
  }
}

/**
 * Get conversation with another user
 * @param {string} userId - Current user ID
 * @param {string} otherUserId - Other user ID
 * @returns {Promise<Object|null>} Conversation data or null
 */
async function getConversationWithUser(userId, otherUserId) {
  const [smallerId, largerId] = [userId, otherUserId].sort();
  const conversationId = `${smallerId}_${largerId}`;

  try {
    const conversationDoc = await db.collection('conversations').doc(conversationId).get();
    if (conversationDoc.exists) {
      return {
        id: conversationDoc.id,
        ...conversationDoc.data()
      };
    }
    return null;
  } catch (error) {
    console.error('Error getting conversation:', error);
    return null;
  }
}

// Export functions for use in other files
window.messaging = {
  getOrCreateConversation,
  sendMessage,
  subscribeToConversations,
  subscribeToMessages,
  markMessagesAsRead,
  getConversationWithUser
};